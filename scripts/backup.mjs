/**
 * backup —— 插件改动快照：UUID 标识、可列出、可整份恢复。
 *
 * 目的：改提示词/契约这类东西，越改越糟是常态。给每次改动留一个 UUID，
 * 事后一句 `restore <ID>` 就能退回。
 *
 * 存放：<repo>/.purge-backups/<uuid>/
 *   ├── manifest.json   元数据（uuid / 时间 / 标签 / git HEAD / 文件哈希）
 *   ├── tree/           仓库快照（不含 .git、node_modules、.purge-backups）
 *   └── home/           可选：$DSH_HOME 的 AGENTS.md 与 prompt-inject.md
 *   index.json          全部备份的清单
 *
 * 用法：
 *   node scripts/backup.mjs save [标签]            # 新建备份，打印 UUID
 *   node scripts/backup.mjs list                   # 列出全部备份
 *   node scripts/backup.mjs show <uuid|前缀>        # 看某次备份的详情
 *   node scripts/backup.mjs restore <uuid|前缀>     # 恢复（会先把当前状态自动存一份）
 *   node scripts/backup.mjs restore <uuid> --home  # 连 $DSH_HOME 的两个提示词文件一起恢复
 *   node scripts/backup.mjs diff <uuid|前缀>        # 与当前状态比，列出有差异的文件
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const STORE = path.join(REPO, ".purge-backups");
const INDEX = path.join(STORE, "index.json");
const SKIP_DIRS = new Set([".git", "node_modules", ".purge-backups"]);
const SKIP_EXT = new Set([".bak", ".asar", ".7z", ".tgz"]);
const HOME = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
const HOME_FILES = ["AGENTS.md", "prompt-inject.md"];
// 仓库外、但属于「有效状态」的文件（如工作区 AGENTS.md、被归档的提示词）。
// 由 .purge-backups/extra.json 配置：{ "extra": ["C:\\abs\\path\\AGENTS.md", ...] }
const EXTRA_CFG = path.join(STORE, "extra.json");

function readExtra() {
  try {
    // PowerShell 的 Set-Content 会写 BOM，JSON.parse 直接吃不下，先剥掉
    const raw = fs.readFileSync(EXTRA_CFG, "utf8").replace(/^\uFEFF/, "");
    const j = JSON.parse(raw);
    return Array.isArray(j.extra) ? j.extra.filter((p) => typeof p === "string") : [];
  } catch { return []; }
}

const argv = process.argv.slice(2);
const cmd = (argv[0] || "list").toLowerCase();
const flags = new Set(argv.filter((a) => a.startsWith("--")));
const arg = argv.slice(1).find((a) => !a.startsWith("--"));

const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);

function readIndex() {
  try { return JSON.parse(fs.readFileSync(INDEX, "utf8")); } catch { return { backups: [] }; }
}
function writeIndex(idx) {
  fs.mkdirSync(STORE, { recursive: true });
  fs.writeFileSync(INDEX, JSON.stringify(idx, null, 2), "utf8");
}

function walkFiles(root, base = root, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      walkFiles(path.join(root, e.name), base, out);
    } else if (e.isFile()) {
      const ext = path.extname(e.name).toLowerCase();
      if (SKIP_EXT.has(ext)) continue;
      out.push(path.relative(base, path.join(root, e.name)));
    }
  }
  return out;
}

function resolveId(idOrPrefix) {
  const idx = readIndex();
  if (!idOrPrefix) return null;
  const exact = idx.backups.find((b) => b.uuid === idOrPrefix);
  if (exact) return exact;
  const hits = idx.backups.filter((b) => b.uuid.startsWith(idOrPrefix));
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) {
    console.log(`前缀 "${idOrPrefix}" 命中 ${hits.length} 个备份，请写长一点：`);
    for (const h of hits) console.log(`  ${h.uuid}  ${h.label || "(无标签)"}`);
    return null;
  }
  return null;
}

function gitHead() {
  try {
    const head = fs.readFileSync(path.join(REPO, ".git", "HEAD"), "utf8").trim();
    if (!head.startsWith("ref: ")) return head.slice(0, 12);
    const refPath = path.join(REPO, ".git", head.slice(5).trim());
    return fs.readFileSync(refPath, "utf8").trim().slice(0, 12);
  } catch { return null; }
}

function doSave(label) {
  const uuid = crypto.randomUUID();
  const dir = path.join(STORE, uuid);
  const tree = path.join(dir, "tree");
  fs.mkdirSync(tree, { recursive: true });

  const files = walkFiles(REPO);
  const entries = [];
  for (const rel of files) {
    const src = path.join(REPO, rel);
    const dst = path.join(tree, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const buf = fs.readFileSync(src);
    fs.writeFileSync(dst, buf);
    entries.push({ path: rel, bytes: buf.length, sha: sha(buf) });
  }

  const home = [];
  const homeDir = path.join(dir, "home");
  for (const name of HOME_FILES) {
    const p = path.join(HOME, name);
    if (!fs.existsSync(p)) continue;
    fs.mkdirSync(homeDir, { recursive: true });
    const buf = fs.readFileSync(p);
    fs.writeFileSync(path.join(homeDir, name), buf);
    home.push({ name, bytes: buf.length, sha: sha(buf) });
  }

  // 仓库外的有效状态文件（工作区 AGENTS.md 等）
  const extra = [];
  const extraDir = path.join(dir, "extra");
  const extraPaths = readExtra();
  for (let i = 0; i < extraPaths.length; i++) {
    const p = extraPaths[i];
    if (!fs.existsSync(p)) continue;
    fs.mkdirSync(extraDir, { recursive: true });
    const buf = fs.readFileSync(p);
    const saved = String(i).padStart(2, "0") + "__" + path.basename(p);
    fs.writeFileSync(path.join(extraDir, saved), buf);
    extra.push({ path: p, saved, bytes: buf.length, sha: sha(buf) });
  }

  const manifest = {
    uuid,
    label: label || "",
    createdAt: new Date().toISOString(),
    gitHead: gitHead(),
    files: entries.length,
    bytes: entries.reduce((n, e) => n + e.bytes, 0),
    home,
    extra,
    entries,
  };
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");

  const idx = readIndex();
  idx.backups.push({
    uuid,
    label: manifest.label,
    createdAt: manifest.createdAt,
    files: manifest.files,
    bytes: manifest.bytes,
    home: home.map((h) => h.name),
  });
  writeIndex(idx);

  console.log("已备份");
  console.log("  UUID : " + uuid);
  console.log("  标签 : " + (label || "(无)"));
  console.log("  文件 : " + manifest.files + " 个 / " + (manifest.bytes / 1024).toFixed(1) + " KB");
  console.log("  家目录: " + (home.length ? home.map((h) => h.name).join(", ") : "(无)"));
  console.log("  外部  : " + (extra.length ? extra.map((h) => path.basename(h.path)).join(", ") : "(无)"));
  console.log("\n恢复命令： node scripts/backup.mjs restore " + uuid);
  return uuid;
}

function doList() {
  const idx = readIndex();
  if (!idx.backups.length) { console.log("还没有备份。先跑： node scripts/backup.mjs save 标签"); return; }
  console.log("UUID".padEnd(38) + "时间".padEnd(22) + "标签");
  console.log("-".repeat(96));
  for (const b of [...idx.backups].reverse()) {
    console.log(b.uuid.padEnd(38) + new Date(b.createdAt).toLocaleString().padEnd(22) + (b.label || "(无)"));
  }
  console.log("\n共 " + idx.backups.length + " 份。恢复： node scripts/backup.mjs restore <UUID或前缀>");
}

function doShow(b) {
  const dir = path.join(STORE, b.uuid);
  const m = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  console.log("UUID     : " + m.uuid);
  console.log("标签     : " + (m.label || "(无)"));
  console.log("时间     : " + new Date(m.createdAt).toLocaleString());
  console.log("git HEAD : " + (m.gitHead || "(无)"));
  console.log("文件     : " + m.files + " 个 / " + (m.bytes / 1024).toFixed(1) + " KB");
  console.log("家目录   : " + (m.home.length ? m.home.map((h) => `${h.name}(${h.bytes}B)`).join(", ") : "(无)"));
}

function doRestore(b, withHome) {
  const dir = path.join(STORE, b.uuid);
  const m = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  const tree = path.join(dir, "tree");
  if (!fs.existsSync(tree)) { console.log("备份目录缺失: " + tree); process.exit(1); }

  console.log("恢复前先把当前状态存一份，便于反悔……");
  doSave("pre-restore " + new Date().toLocaleString());

  let n = 0;
  for (const e of m.entries) {
    const src = path.join(tree, e.path);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(REPO, e.path);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    n++;
  }
  console.log(`已恢复 ${n} 个文件 → ${REPO}`);

  if (withHome) {
    let hn = 0;
    for (const h of m.home) {
      const src = path.join(dir, "home", h.name);
      if (!fs.existsSync(src)) continue;
      fs.copyFileSync(src, path.join(HOME, h.name));
      hn++;
    }
    console.log(`已恢复 ${hn} 个家目录文件 → ${HOME}`);

    let en = 0;
    for (const h of m.extra || []) {
      const src = path.join(dir, "extra", h.saved);
      if (!fs.existsSync(src)) continue;
      fs.mkdirSync(path.dirname(h.path), { recursive: true });
      fs.copyFileSync(src, h.path);
      en++;
    }
    if ((m.extra || []).length) console.log(`已恢复 ${en} 个外部文件`);
  } else if (m.home.length || (m.extra || []).length) {
    const names = [...m.home.map((h) => h.name), ...(m.extra || []).map((h) => path.basename(h.path))];
    console.log(`(${names.join(", ")} 未恢复；要一起恢复加 --home)`);
  }

  const deleted = m.entries.filter((e) => !fs.existsSync(path.join(tree, e.path)));
  if (deleted.length) console.log(`警告：备份里有 ${deleted.length} 个文件在快照中缺失，已跳过`);
  console.log("\n重启 dsh 后生效。");
}

function doDiff(b) {
  const dir = path.join(STORE, b.uuid);
  const m = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  const changed = [];
  for (const e of m.entries) {
    const cur = path.join(REPO, e.path);
    if (!fs.existsSync(cur)) { changed.push(["删除", e.path]); continue; }
    const buf = fs.readFileSync(cur);
    if (sha(buf) !== e.sha) changed.push(["改动", e.path]);
  }
  const snapshot = new Set(m.entries.map((e) => e.path));
  for (const rel of walkFiles(REPO)) if (!snapshot.has(rel)) changed.push(["新增", rel]);
  if (!changed.length) { console.log("与备份 " + b.uuid.slice(0, 8) + " 完全一致。"); return; }
  console.log(`与备份 ${b.uuid.slice(0, 8)} 相比，${changed.length} 处不同：`);
  for (const [kind, p] of changed) console.log(`  ${kind}  ${p}`);
}

function doRemove(b) {
  const idx = readIndex();
  const dir = path.join(STORE, b.uuid);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  idx.backups = idx.backups.filter((x) => x.uuid !== b.uuid);
  writeIndex(idx);
  console.log("已删除备份 " + b.uuid + (b.label ? "（" + b.label + "）" : ""));
}

// ---- dispatch ----
if (cmd === "save") {
  doSave(arg);
} else if (cmd === "list" || cmd === "ls") {
  doList();
} else if (cmd === "show") {
  const b = resolveId(arg); if (!b) { console.log("找不到备份: " + (arg || "(空)")); process.exit(1); } doShow(b);
} else if (cmd === "restore") {
  const b = resolveId(arg); if (!b) { console.log("找不到备份: " + (arg || "(空)")); process.exit(1); } doRestore(b, flags.has("--home"));
} else if (cmd === "diff") {
  const b = resolveId(arg); if (!b) { console.log("找不到备份: " + (arg || "(空)")); process.exit(1); } doDiff(b);
} else if (cmd === "rm" || cmd === "remove") {
  const b = resolveId(arg); if (!b) { console.log("找不到备份: " + (arg || "(空)")); process.exit(1); } doRemove(b);
} else {
  console.log("用法:");
  console.log("  node scripts/backup.mjs save [标签]");
  console.log("  node scripts/backup.mjs list");
  console.log("  node scripts/backup.mjs show <uuid|前缀>");
  console.log("  node scripts/backup.mjs restore <uuid|前缀> [--home]");
  console.log("  node scripts/backup.mjs diff <uuid|前缀>");
  console.log("  node scripts/backup.mjs rm <uuid|前缀>");
}
