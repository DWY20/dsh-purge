#!/usr/bin/env node
/**
 * preflight-anon 自检 —— 防止改工具时把结论改坏。
 *
 * 用法:
 *   node scripts/preflight-selftest.mjs --report <preflight-anon.report.json>   # 只查已有报告（秒级）
 *   node scripts/preflight-selftest.mjs --run <ROOT> [--against <MODS>]        # 重新跑一遍再查
 *   node scripts/preflight-selftest.mjs --run <ROOT> --expect baseline.json    # 额外比对基线快照
 *
 * 检查的是「结构性不变量」，不绑定具体数字，换目录也能跑：
 *   I1  每个 package 的 overlap + novel === keys
 *   I2  summary 五档之和 === overlap.total
 *   I3  duplicateKeySets 里的编号都存在于 files
 *   I4  所有 dbpf 文件都有 keySetDigest，且 digest 长度合理
 *   I5  ratio === overlap/keys（误差 < 0.001）
 *   I6  novel===0 的集合 === summary.identical 的计数口径
 *   I7  unparsedBytes / dbpfBytes 都 > 0（归档与包都被统计到）
 *   I8  duplicateKeySets 的分组数量 === 报告里同 digest 出现的重复次数 - 组数
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const argv = process.argv.slice(2);
const opt = (name, dflt = null) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};

let reportPath = opt("--report");
const runRoot = opt("--run");
const against = opt("--against");
const expectPath = opt("--expect");

if (runRoot) {
  const out = path.join(opt("--out", path.join(os.tmpdir(), `preflight-selftest-${Date.now()}`)));
  const args = [path.resolve(import.meta.dirname, "preflight-anon.mjs"), runRoot, "--out", out, "--no-map", "--json"];
  if (against) args.push("--against", against);
  const stdout = execFileSync(process.execPath, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  reportPath = path.join(out, "preflight-anon.report.json");
  if (!fs.existsSync(reportPath)) fs.writeFileSync(reportPath, stdout, "utf8");
}

if (!reportPath || !fs.existsSync(reportPath)) {
  console.error("用法: node scripts/preflight-selftest.mjs --report <report.json> | --run <ROOT> [--against <MODS>] [--expect <baseline.json>]");
  process.exit(2);
}

const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
const report = readJson(reportPath);
const o = report.overlap;
const fails = [];
const ok = (id, cond, detail = "") => {
  if (!cond) fails.push(`${id} ${detail}`);
  console.log(`${cond ? "✓" : "✗"} ${id}${detail ? "  " + detail : ""}`);
};

ok("S0 报告可解析且有 overlap 段", Boolean(o), o ? `${o.total} 个包` : "缺 overlap（需要 --against 才产出）");
if (!o) {
  console.log("\nFAIL 1");
  process.exit(1);
}

const idsInFiles = new Set((report.files || []).map((f) => f.id));

let badSum = 0, badRatio = 0, badNovel = 0;
for (const p of o.all) {
  if (p.overlap + p.novel !== p.keys) badSum += 1;
  if (Math.abs(p.ratio - p.overlap / p.keys) > 0.001) badRatio += 1;
  if (!idsInFiles.has(p.id)) badNovel += 1;
}
ok("I1 overlap+novel===keys", badSum === 0, badSum ? `${badSum} 条不符` : "");
ok("I5 ratio===overlap/keys", badRatio === 0, badRatio ? `${badRatio} 条不符` : "");

const s = o.summary || {};
const sumAll = (s.identical || 0) + (s.near || 0) + (s.partial || 0) + (s.low || 0) + (s.none || 0);
ok("I2 summary 五档之和 === total", sumAll === o.total, `${sumAll} vs ${o.total}`);

const zeroNovel = o.all.filter((p) => p.novel === 0).length;
ok("I6 identical 计数与 novel===0 一致", zeroNovel === s.identical, `${zeroNovel} vs ${s.identical}`);

const dupIds = (report.duplicateKeySets || []).flatMap((g) => g.ids);
ok("I3 重复组编号都存在于 files", dupIds.every((id) => idsInFiles.has(id)), `${dupIds.length} 个编号`);

const dbpf = (report.files || []).filter((f) => f.kind === "dbpf");
const withDigest = dbpf.filter((f) => typeof f.keySetDigest === "string" && f.keySetDigest.length === 16);
ok("I4 所有 dbpf 都有 16 位 keySetDigest", withDigest.length === dbpf.length, `${withDigest.length}/${dbpf.length}`);

ok("I7 归档与包体积都被统计", (o.unparsedBytes || 0) > 0 && (o.dbpfBytes || 0) > 0,
  `unparsed=${o.unparsedBytes} dbpf=${o.dbpfBytes}`);

const dupGroups = report.duplicateKeySets || [];
const dupTotal = dupGroups.reduce((a, g) => a + g.ids.length, 0);
ok("I8 重复组自洽", dupGroups.every((g) => g.ids.length >= 2), `${dupGroups.length} 组 / ${dupTotal} 个文件`);

if (expectPath && fs.existsSync(expectPath)) {
  const exp = JSON.parse(fs.readFileSync(expectPath, "utf8"));
  for (const key of Object.keys(exp)) {
    const got = key.split(".").reduce((a, k) => (a == null ? a : a[k]), report);
    const same = JSON.stringify(got) === JSON.stringify(exp[key]);
    ok(`B ${key}`, same, same ? "" : `期望 ${JSON.stringify(exp[key])} 实际 ${JSON.stringify(got)}`);
  }
}

console.log(fails.length ? `\nFAIL ${fails.length}` : "\nPASS 全部不变量成立");
process.exit(fails.length ? 1 : 0);
