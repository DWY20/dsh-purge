#!/usr/bin/env node
/**
 * preflight-anon —— 结构预检，语义不出进程。
 *
 * 目标：把「目录里有什么」变成「结构上差在哪」。所有真实文件名/目录名只在内存映射表内，
 * stdout 只输出 ANON_xxx 编号 + 字节级结构指标（entries / stbl / keySetDigest / 重叠度）。
 * 这样丢给模型的是纯 DBPF 差分，模型不需要、也无法从名字做语义归类。
 *
 * 用法:
 *   node scripts/preflight-anon.mjs <ROOT> [--against <MODS_ROOT>] [--out <dir>] [--no-map] [--json]
 *
 * 输出:
 *   stdout  : 匿名结构摘要（默认）或完整 JSON（--json）
 *   <out>/preflight-anon.report.json  匿名报告
 *   <out>/preflight-anon.map.json     编号 ↔ 真实路径（默认写；--no-map 关掉）
 *
 * 退出码: 0 正常 / 2 参数或读取错误。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { createHash } from "node:crypto";

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n, d = null) => {
  const i = argv.indexOf(n);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const ROOT = argv.find((a) => !a.startsWith("--") && !argv.includes("--against", argv.indexOf(a) - 1));
if (!ROOT) {
  console.error("usage: node scripts/preflight-anon.mjs <ROOT> [--against <MODS_ROOT>] [--out <dir>] [--no-map] [--json]");
  process.exit(2);
}
const AGAINST = opt("--against");
const OUT_DIR = opt("--out", path.join(ROOT, "_preflight"));
const EMIT_MAP = !flag("--no-map");
const JSON_ONLY = flag("--json");

// ── 匿名编号 ────────────────────────────────────────────────────────────────
const map = new Map();          // 真实相对路径 -> ANON
const used = new Set();
function anon(rel) {
  if (map.has(rel)) return map.get(rel);
  let id;
  do { id = `ANON_${String(used.size + 1).padStart(3, "0")}`; } while (used.has(id));
  used.add(id);
  map.set(rel, id);
  return id;
}

// ── DBPF 索引（只读头 + 索引区，不读数据段）───────────────────────────────
function contentSha1(fp) {
  return createHash("sha1").update(fs.readFileSync(fp)).digest("hex").slice(0, 16);
}

function readDbpf(fp) {
  const fd = fs.openSync(fp, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const head = Buffer.alloc(96);
    fs.readSync(fd, head, 0, 96, 0);
    if (head.toString("ascii", 0, 4) !== "DBPF") return null;
    const count = head.readUInt32LE(0x24);
    const idxSize = head.readUInt32LE(0x2c);
    const cands = [head.readUInt32LE(0x40), head.readUInt32LE(0x28)].filter((p) => p > 0 && p < size);
    const idxPos = cands[0] ?? 0;
    let es = 32;
    const implied = (idxSize - 4) / count;
    if (implied >= 23 && implied <= 40) es = Math.round(implied);
    if (!idxPos || !idxSize || idxSize > size) return { size, count, idxPos: 0, entries: 0, keys: [], stbl: 0, locales: 0 };
    const buf = Buffer.alloc(Math.min(idxSize, size - idxPos));
    fs.readSync(fd, buf, 0, buf.length, idxPos);
    const keys = [];
    for (let i = 0; i < count; i++) {
      const o = 4 + i * es;
      if (o + 16 > buf.length) break;
      const type = buf.readUInt32LE(o);
      const group = buf.readUInt32LE(o + 4);
      const hi = buf.readUInt32LE(o + 8);
      const lo = buf.readUInt32LE(o + 12);
      keys.push(
        type.toString(16).padStart(8, "0") + ":" +
        group.toString(16).padStart(8, "0") + ":" +
        hi.toString(16).padStart(8, "0") + lo.toString(16).padStart(8, "0"),
      );
    }
    const stbl = keys.filter((k) => k.startsWith("220557da")).length;
    const locales = new Set(keys.filter((k) => k.startsWith("220557da")).map((k) => k.split(":")[2].slice(0, 2))).size;
    return { size, count, idxPos, entries: keys.length, keys, stbl, locales };
  } finally {
    fs.closeSync(fd);
  }
}

// ── zip 成员级访问（归档内 package 解析用）────────────────────────────────
/** 读中央目录，返回 [{name, method, csize, usize, localOff}]。 */
function listZipMembers(fp) {
  const fd = fs.openSync(fp, "r");
  try {
    const size = fs.fstatSync(fd).size;
    if (size < 22) return null;
    const tailLen = Math.min(size, 66 * 1024);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) return null;
    const count = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOff = tail.readUInt32LE(eocd + 16);
    if (!cdOff || cdOff >= size) return [];
    const cd = Buffer.alloc(Math.min(cdSize, size - cdOff));
    fs.readSync(fd, cd, 0, cd.length, cdOff);
    const members = [];
    let p = 0;
    for (let i = 0; i < count && p + 46 <= cd.length; i++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) break;
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const cmtLen = cd.readUInt16LE(p + 32);
      members.push({
        name: cd.toString("utf8", p + 46, p + 46 + nameLen),
        method: cd.readUInt16LE(p + 10),
        csize: cd.readUInt32LE(p + 20),
        usize: cd.readUInt32LE(p + 24),
        localOff: cd.readUInt32LE(p + 42),
      });
      p += 46 + nameLen + extraLen + cmtLen;
    }
    return members;
  } finally {
    fs.closeSync(fd);
  }
}

/** 解出单个成员的数据（stored / deflate）。 */
function readZipMember(fp, m) {
  const fd = fs.openSync(fp, "r");
  try {
    const lh = Buffer.alloc(30);
    fs.readSync(fd, lh, 0, 30, m.localOff);
    const dataOff = m.localOff + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
    const raw = Buffer.alloc(m.csize);
    fs.readSync(fd, raw, 0, m.csize, dataOff);
    if (m.method === 0) return raw;
    if (m.method === 8) return zlib.inflateRawSync(raw, { maxOutputLength: m.usize + 1024 });
    return null;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/** 从内存 buffer 解析 DBPF 索引（归档内文件用）。 */
function parseDbpfBuffer(buf) {
  if (buf.length < 96 || buf.toString("ascii", 0, 4) !== "DBPF") return null;
  const count = buf.readUInt32LE(0x24);
  const idxSize = buf.readUInt32LE(0x2c);
  const cands = [buf.readUInt32LE(0x40), buf.readUInt32LE(0x28)].filter((p) => p > 0 && p < buf.length);
  const idxPos = cands[0] ?? 0;
  let es = 32;
  const implied = (idxSize - 4) / count;
  if (implied >= 23 && implied <= 40) es = Math.round(implied);
  if (!idxPos || !idxSize || idxPos + idxSize > buf.length) return { entries: 0, keys: [] };
  const keys = [];
  for (let i = 0; i < count; i++) {
    const o = idxPos + 4 + i * es;
    if (o + 16 > buf.length) break;
    keys.push(
      buf.readUInt32LE(o).toString(16).padStart(8, "0") + ":" +
      buf.readUInt32LE(o + 4).toString(16).padStart(8, "0") + ":" +
      buf.readUInt32LE(o + 8).toString(16).padStart(8, "0") + buf.readUInt32LE(o + 12).toString(16).padStart(8, "0"),
    );
  }
  return { entries: keys.length, keys };
}

// ── zip / ts4script 中央目录 ────────────────────────────────────────────────
function readZip(fp) {
  const fd = fs.openSync(fp, "r");
  try {
    const size = fs.fstatSync(fd).size;
    if (size < 22) return null;
    const tailLen = Math.min(size, 66 * 1024);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) return null;
    const entries = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOff = tail.readUInt32LE(eocd + 16);
    if (!cdOff || cdOff >= size) return { size, entries, pyc: 0, pyMagic: null, hashOfNames: null };
    const cd = Buffer.alloc(Math.min(cdSize, size - cdOff));
    fs.readSync(fd, cd, 0, cd.length, cdOff);
    let p = 0, pyc = 0, pyMagic = null;
    const names = [];
    for (let i = 0; i < entries && p + 46 <= cd.length; i++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) break;
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const cmtLen = cd.readUInt16LE(p + 32);
      const localOff = cd.readUInt32LE(p + 42);
      const name = cd.toString("utf8", p + 46, p + 46 + nameLen);
      names.push(name);
      if (name.endsWith(".pyc")) {
        pyc += 1;
        if (!pyMagic) {
          const lh = Buffer.alloc(30);
          fs.readSync(fd, lh, 0, 30, localOff);
          const dataOff = localOff + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
          const head = Buffer.alloc(8);
          fs.readSync(fd, head, 0, 8, dataOff);
          pyMagic = head.slice(0, 2).toString("hex");
        }
      }
      p += 46 + nameLen + extraLen + cmtLen;
    }
    // 名字集合只用于内部差分，不落报告
    const hashOfNames = createHash("sha1").update(names.sort().join("\n"), "utf8").digest("hex").slice(0, 16);
    return { size, entries, pyc, pyMagic, hashOfNames };
  } finally {
    fs.closeSync(fd);
  }
}

// ── 遍历 ────────────────────────────────────────────────────────────────────
function walk(dir, out = []) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}

const files = walk(ROOT);
const rows = [];
const dirAgg = new Map();

for (const fp of files) {
  const rel = path.relative(ROOT, fp);
  const dir = path.dirname(rel);
  const st = fs.statSync(fp);
  const ext = path.extname(fp).toLowerCase();
  const r = { id: anon(rel), ext: ext.replace(".", "") || "none", bytes: st.size };
  if (ext === ".package") {
    const d = readDbpf(fp);
    if (d) Object.assign(r, { kind: "dbpf", entries: d.entries, stbl: d.stbl, locales: d.locales });
    else r.kind = "package-unparsed";
  } else if (ext === ".ts4script") {
    const z = readZip(fp);
    if (z) Object.assign(r, { kind: "zip", entries: z.entries, pyc: z.pyc, pyMagic: z.pyMagic });
    else r.kind = "zip-unparsed";
  } else if ([".zip", ".7z", ".rar"].includes(ext)) {
    r.kind = ext.slice(1);
  } else if (ext === ".txt" || ext === ".md") {
    r.kind = "text";
  } else {
    r.kind = ext ? ext.slice(1) : "none";
  }
  if (r.kind === "dbpf") {
    // 键集合摘要只在内部算，报告里只放 digest
    const d = readDbpf(fp);
    r.keySetDigest = createHash("sha1").update([...new Set(d.keys)].sort().join(","), "utf8").digest("hex").slice(0, 16);
  }
  rows.push(r);
  const key = dir || ".";
  const a = dirAgg.get(key) || { id: anon(key), files: 0, bytes: 0, entries: 0, kinds: new Set() };
  a.files += 1; a.bytes += r.bytes; a.entries += r.entries || 0; a.kinds.add(r.kind);
  dirAgg.set(key, a);
}

// ── 批内重复 / 近似重复 ─────────────────────────────────────────────────────
const byDigest = new Map();
for (const r of rows) {
  if (!r.keySetDigest) continue;
  if (!byDigest.has(r.keySetDigest)) byDigest.set(r.keySetDigest, []);
  byDigest.get(r.keySetDigest).push(r.id);
}
const dupGroups = [...byDigest.entries()].filter(([, v]) => v.length > 1).map(([d, v]) => ({ digest: d, ids: v }));

// ── 对现有 Mods 的键重叠（可选）─────────────────────────────────────────────
/**
 * 既有库键索引缓存：3,574 个包扫一遍要 ~19 s（冷），钩子每次拦截都扫是不可接受的。
 * 缓存按「库目录 mtime」失效，命中时只做一次 6 MB 文本读入（~150 ms）。
 *   --refresh-index 强制重建；缓存放 <out>/.index-cache，不进上下文。
 */
function loadIndexCache(cacheFile, stamp) {
  try {
    const meta = fs.readFileSync(`${cacheFile}.stamp`, "utf8").split("\n");
    if (meta[0] !== stamp) return null;
    const keys = fs.readFileSync(cacheFile, "utf8").split("\n");
    if (keys.length && keys[keys.length - 1] === "") keys.pop();
    return {
      keys: new Set(keys),
      scanned: Number(meta[1] || 0),
      failed: Number(meta[2] || 0),
    };
  } catch {
    return null;
  }
}
function saveIndexCache(cacheFile, stamp, keys, scanned, failed) {
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, `${[...keys].join("\n")}\n`, "utf8");
    fs.writeFileSync(`${cacheFile}.stamp`, `${stamp}\n${scanned}\n${failed}\n`, "utf8");
  } catch { /* 缓存失败不影响结果 */ }
}

let overlapReport = null;
if (AGAINST && fs.existsSync(AGAINST)) {
  // 缓存放稳定位置：钩子每次用新的 <out> 目录，放 out 里会永远打不中。
  const cacheDir = opt("--index-cache", path.join(os.tmpdir(), "dsh-preflight-index"));
  // ---------------------------------------------------------------------
  // 逐文件键缓存：整库 mtime 作废太脆——目标目录常常就是 against 目录本身，
  // 拷一个包进去 mtime 就变，缓存全废，于是每次拦截重扫 3,573 个包 ≈ 20-40 s。
  // 改成按 (相对路径, size, mtimeMs) 记忆每个包解析出的 keys，只有真变过的包重解。
  // ---------------------------------------------------------------------
  const perFileCache = path.join(
    cacheDir,
    `pkgkeys-${createHash("sha1").update(path.resolve(AGAINST)).digest("hex").slice(0, 16)}.json`,
  );
  const loadPerFile = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(perFileCache, "utf8"));
      return parsed?.version === 1 && parsed.entries ? parsed.entries : {};
    } catch { return {}; }
  };
  const savePerFile = (entries) => {
    try {
      fs.mkdirSync(path.dirname(perFileCache), { recursive: true });
      fs.writeFileSync(perFileCache, JSON.stringify({ version: 1, entries }), "utf8");
    } catch { /* 缓存失败不影响结果 */ }
  };

  const prior = flag("--refresh-index") ? {} : loadPerFile();
  const nextEntries = {};
  const index = new Set();
  let scanned = 0;
  let failed = 0;
  let reused = 0;
  let reparsed = 0;
  const t0 = Date.now();
  for (const fp of walk(AGAINST).filter((f) => f.toLowerCase().endsWith(".package"))) {
    const rel = path.relative(AGAINST, fp);
    let st;
    try { st = fs.statSync(fp); } catch { failed += 1; continue; }
    const prev = prior[rel];
    let keys;
    if (Array.isArray(prev) && prev[0] === st.size && prev[1] === st.mtimeMs && Array.isArray(prev[2])) {
      keys = prev[2];
      reused += 1;
    } else {
      const d = readDbpf(fp);
      if (!d) { failed += 1; continue; }
      keys = d.keys;
      reparsed += 1;
    }
    nextEntries[rel] = [st.size, st.mtimeMs, keys];
    for (const k of keys) index.add(k);
    scanned += 1;
  }
  savePerFile(nextEntries);
  overlapReport = Object.assign(overlapReport || {}, {
    indexMs: Date.now() - t0,
    reused,
    reparsed,
  });
  // 旧的整库缓存保留 30 天，无需清理（key 里带 against 路径哈希）。
  const indexSource = reparsed === 0 ? "cache" : reused > 0 ? "incremental" : "scan";

  const per = [];
  for (const fp of files.filter((f) => f.toLowerCase().endsWith(".package"))) {
    const rel = path.relative(ROOT, fp);
    const d = readDbpf(fp);
    if (!d || !d.keys.length) continue;
    const uniq = [...new Set(d.keys)];
    let hit = 0, novel = 0;
    for (const k of uniq) { if (index.has(k)) hit += 1; else novel += 1; }
    per.push({
      id: anon(rel),
      keys: uniq.length,
      overlap: hit,
      novel,
      ratio: Number((hit / uniq.length).toFixed(3)),
      // ratio=1.0 只说明「键都在库里」，不代表内容相同（调参版本会撞键集）。
      // contentSha1 才能区分「同一份文件」与「同键集不同内容」。
      contentSha1: contentSha1(fp),
      bytes: fs.statSync(fp).size,
    });
  }
  per.sort((a, b) => b.ratio - a.ratio || b.novel - a.novel);
  const bucket = { identical: 0, near: 0, partial: 0, low: 0, none: 0 };
  for (const p of per) {
    if (p.novel === 0) bucket.identical += 1;
    else if (p.ratio >= 0.9) bucket.near += 1;
    else if (p.ratio >= 0.5) bucket.partial += 1;
    else if (p.ratio > 0) bucket.low += 1;
    else bucket.none += 1;
  }
  overlapReport = {
    against: {
      packages: scanned,
      unparsed: failed,
      uniqueKeys: index.size,
      indexSource,                                  // cache | scan
      indexMs: overlapReport?.indexMs ?? 0,
    },
    all: per,                       // 全量 45 条，不再 top-12 截断
    summary: bucket,
    clean: per.filter((p) => p.ratio === 0).length,
    total: per.length,
    // 未参与比对的体积占比：归档未解包，删之前必须知道这块有多大
    unparsedBytes: rows.filter((r) => ["zip", "7z", "rar"].includes(r.kind) && r.ext !== "ts4script")
      .reduce((a, r) => a + r.bytes, 0),
    dbpfBytes: rows.filter((r) => r.kind === "dbpf").reduce((a, r) => a + r.bytes, 0),
  };
}

// ── 归档内 package（--archives，可选，代价是解压体积）──────────────────────
let archiveReport = null;
if (flag("--archives")) {
  const extractedDigests = new Set(rows.filter((r) => r.keySetDigest).map((r) => r.keySetDigest));
  const maxMb = Number(opt("--archive-max-mb", "200")) * 1048576;
  const zips = files.filter((f) => /\.zip$/i.test(f) && !/\.ts4script$/i.test(f));
  const per = [];
  for (const fp of zips) {
    const rel = path.relative(ROOT, fp);
    const bytes = fs.statSync(fp).size;
    const members = listZipMembers(fp);
    if (!members) { per.push({ id: anon(rel), ext: "zip", parsed: false, bytes }); continue; }
    const pkgs = members.filter((m) => /\.package$/i.test(m.name) && m.usize <= maxMb);
    const digests = [];
    let keys = 0, dup = 0, failed = 0, unsupported = 0;
    for (const m of pkgs) {
      // method 9 = Deflate64，Node zlib 不支持；如实标注，不混进 failed。
      if (m.method !== 0 && m.method !== 8) { unsupported += 1; continue; }
      const data = readZipMember(fp, m);
      if (!data) { failed += 1; continue; }
      const d = parseDbpfBuffer(data);
      if (!d || !d.keys.length) { failed += 1; continue; }
      keys += d.keys.length;
      const dg = createHash("sha1").update([...new Set(d.keys)].sort().join(",")).digest("hex").slice(0, 16);
      digests.push(dg);
      if (extractedDigests.has(dg)) dup += 1;
    }
    per.push({
      id: anon(rel),
      ext: "zip",
      parsed: true,
      members: members.length,
      packages: pkgs.length,
      parsedPackages: digests.length,
      failed,
      unsupportedDeflate64: unsupported,
      keys,
      duplicatesOfExtracted: dup,
      bytes,
    });
  }
  const z7 = files.filter((f) => /\.7z$/i.test(f));
  archiveReport = {
    zips: per,
    summary: {
      zips: per.length,
      zipsParsed: per.filter((p) => p.parsed).length,
      packages: per.reduce((a, p) => a + (p.packages || 0), 0),
      keys: per.reduce((a, p) => a + (p.keys || 0), 0),
      duplicatesOfExtracted: per.reduce((a, p) => a + (p.duplicatesOfExtracted || 0), 0),
      unsupportedDeflate64: per.reduce((a, p) => a + (p.unsupportedDeflate64 || 0), 0),
      failed: per.reduce((a, p) => a + (p.failed || 0), 0),
      bytes: per.reduce((a, p) => a + p.bytes, 0),
    },
    sevenZip: {
      count: z7.length,
      bytes: z7.reduce((a, f) => a + fs.statSync(f).size, 0),
      note: "本机无 7z 可执行文件，未解析",
    },
  };
}

// ── 落盘 ────────────────────────────────────────────────────────────────────
fs.mkdirSync(OUT_DIR, { recursive: true });
// --bucket: 只影响摘要输出。报告 JSON 保留精确值（人读/工具用），摘要给模型时降精度，
// 防止模型用「2983 个资源 + 幼儿园服装名」这种组合反推内容。
const BUCKET = flag("--bucket");
const eBucket = (n) => (!n ? "0" : n < 100 ? "<100" : n < 500 ? "100-500" : n < 1500 ? "500-1.5k" : n < 3000 ? "1.5k-3k" : ">3k");
const bBucket = (n) => (!n ? "0" : n < 10 * 1048576 ? "<10MB" : n < 50 * 1048576 ? "10-50MB" : n < 100 * 1048576 ? "50-100MB" : ">100MB");
const rBucket = (r) => (r >= 1 ? "1.0" : r >= 0.9 ? "~0.9" : r >= 0.7 ? "~0.8" : r >= 0.3 ? "~0.5" : r > 0 ? "low" : "0");
const report = {
  generatedAt: new Date().toISOString(),
  root: "ANON_ROOT",
  totals: {
    files: rows.length,
    bytes: rows.reduce((a, r) => a + r.bytes, 0),
    dbpf: rows.filter((r) => r.kind === "dbpf").length,
    zipContainers: rows.filter((r) => r.kind === "zip").length,
    archives: rows.filter((r) => ["zip", "7z", "rar"].includes(r.kind) && r.ext !== "ts4script").length,
    directories: dirAgg.size,
  },
  directories: [...dirAgg.values()]
    .map((a) => ({ id: a.id, files: a.files, bytes: a.bytes, entries: a.entries, kinds: [...a.kinds].sort() }))
    .sort((a, b) => b.entries - a.entries),
  duplicateKeySets: dupGroups,
  overlap: overlapReport,
  archive: archiveReport,
  files: rows.sort((a, b) => (b.entries || 0) - (a.entries || 0)),
};
fs.writeFileSync(path.join(OUT_DIR, "preflight-anon.report.json"), JSON.stringify(report, null, 2), "utf8");
if (EMIT_MAP) {
  fs.writeFileSync(
    path.join(OUT_DIR, "preflight-anon.map.json"),
    JSON.stringify(Object.fromEntries([...map.entries()].map(([k, v]) => [v, k])), null, 2),
    "utf8",
  );
}

if (flag("--digest")) {
  const t = report.totals;
  const sz = BUCKET ? bBucket(t.bytes) : (t.bytes / 1048576).toFixed(1) + "MB";
  const top = report.directories.filter((d) => d.entries > 0).slice(0, 8)
    .map((d) => `${d.id}:${d.files}f/${BUCKET ? eBucket(d.entries) : d.entries}e`).join(" ");
  const dups = report.duplicateKeySets.map((g) => `[${g.ids.join(",")}]`).join(" ") || "none";
  console.log(`PREFLIGHT_ANON root=ANON_ROOT files=${t.files} dirs=${t.directories} dbpf=${t.dbpf} zip=${t.zipContainers} archives=${t.archives} size=${sz}`);
  console.log(`top: ${top}`);
  console.log(`identical-key-sets: ${dups}`);
  if (report.overlap) {
    const o = report.overlap;
    const pk = (n) => (BUCKET ? eBucket(n) : n);
    console.log(`overlap: vs ${o.against.packages} pkgs / ${pk(o.against.uniqueKeys)} keys; novel=0 ${o.summary.identical}/${o.total}, near(<=0.9) ${o.summary.near}, partial ${o.summary.partial}, low ${o.summary.low}, none ${o.summary.none}`);
    console.log("  " + o.all.slice(0, 14)
      .map((p) => (BUCKET
        ? `${p.id}:novel=${p.novel === 0 ? "0" : eBucket(p.novel)}`
        : `${p.id}:novel=${p.novel} keys=${p.keys} sha=${p.contentSha1}`))
      .join(" "));
    console.log(`  unparsed-archives=${bBucket(o.unparsedBytes)} vs dbpf=${bBucket(o.dbpfBytes)}（归档未参与比对）`);
  }
  if (report.archive) {
    const a = report.archive.summary;
    console.log(`archive-scan: zips ${a.zipsParsed}/${a.zips}, packages ${a.packages}, keys ${BUCKET ? eBucket(a.keys) : a.keys}, already-extracted ${a.duplicatesOfExtracted}/${a.packages}, deflate64 ${a.unsupportedDeflate64}, failed ${a.failed}, 7z ${report.archive.sevenZip.count} 个未解析`);
  }
  // 默认不把报告路径交给模型：本轮实测它会顺着路径去读 report / map，绕过匿名。
  if (flag("--with-path")) console.log(`full-report=${path.join(OUT_DIR, "preflight-anon.report.json")}（勿整份贴入上下文）`);
  else console.log("（摘要到此为止；完整报告留在 <out> 目录，由人查看，不进上下文）");
} else if (JSON_ONLY) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const t = report.totals;
  console.log(`# 结构预检（匿名）  root=ANON_ROOT`);
  console.log(`files=${t.files}  dirs=${t.directories}  dbpf=${t.dbpf}  zip=${t.zipContainers}  archives=${t.archives}  bytes=${t.bytes}`);
  console.log(`\n## 目录（按资源数）`);
  console.log("id       files   entries      bytes  kinds");
  for (const d of report.directories) {
    console.log(`${d.id}  ${String(d.files).padStart(5)}  ${String(d.entries).padStart(7)}  ${String(d.bytes).padStart(10)}  ${d.kinds.join(",")}`);
  }
  console.log(`\n## 批内键集合完全相同（${dupGroups.length} 组）`);
  for (const g of dupGroups) console.log(`  ${g.digest}  ${g.ids.join(" ")}`);
  if (overlapReport) {
    const o = overlapReport;
    console.log(`\n## 与现有库重叠（现有 ${o.against.packages} 包 / ${o.against.uniqueKeys} 键，未解析 ${o.against.unparsed}）`);
    console.log("id       keys   overlap  ratio");
    for (const p of o.top) console.log(`${p.id}  ${String(p.keys).padStart(5)}  ${String(p.overlap).padStart(7)}  ${p.ratio}`);
    console.log(`零重叠 ${o.clean}/${o.total}`);
  }
  console.log(`\n报告: ${path.join(OUT_DIR, "preflight-anon.report.json")}`);
  if (EMIT_MAP) console.log(`映射: ${path.join(OUT_DIR, "preflight-anon.map.json")}（仅人读，勿入上下文）`);
}
