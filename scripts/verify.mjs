#!/usr/bin/env node
/**
 * verify —— 一条命令跑完全部本地回归。
 *
 *   node scripts/verify.mjs             # 提示词审计 + 钩子单测 + preflight 自检（找最近报告）
 *   node scripts/verify.mjs --report <preflight-anon.report.json>   # 指定报告
 *
 * 退出码 0 = 全绿；1 = 有失败；2 = 用法问题。
 * 子进程用 stdio:'inherit' 直接继承输出（沙箱下 pipe 会被拦）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const here = import.meta.dirname;
const root = path.resolve(here, "..");
const argv = process.argv.slice(2);
const opt = (n) => {
  const i = argv.indexOf(n);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
};

/** 找一份最近的 preflight 报告：显式参数 > 环境变量 > 常见位置扫描。 */
function findReport() {
  const explicit = opt("--report") || process.env.DSH_PREFLIGHT_REPORT;
  if (explicit && fs.existsSync(explicit)) return explicit;
  const bases = [
    path.join(os.tmpdir(), "dsh-preflight"),
    path.join(os.tmpdir(), "pf-arch"),
    path.join(os.tmpdir(), "pf-b"),
    path.join(os.tmpdir(), "pf-a"),
  ];
  const hits = [];
  const walk = (dir, depth) => {
    if (depth < 0) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, depth - 1);
      else if (e.name === "preflight-anon.report.json") {
        try { hits.push({ p, m: fs.statSync(p).mtimeMs }); } catch { /* ignore */ }
      }
    }
  };
  for (const b of bases) walk(b, 3);
  hits.sort((a, b) => b.m - a.m);
  return hits.length ? hits[0].p : null;
}

const steps = [];
const run = (name, file, args) => {
  const t0 = Date.now();
  console.log(`\n═══ ${name} ═══`);
  const r = spawnSync(process.execPath, [path.join(here, file), ...args], { cwd: root, stdio: "inherit" });
  const ms = Date.now() - t0;
  const ok = r.status === 0;
  steps.push({ name, ok, ms, status: r.status });
  return ok;
};

const skip = (name, why) => {
  console.log(`\n═══ ${name} ═══\nSKIP  ${why}`);
  steps.push({ name, ok: true, skipped: true, why });
};

// 1) 提示词审计：三份全量
run("提示词审计 (audit:prompt:all)", "prompt-audit.mjs", ["--all"]);

// 2) 钩子单测
run("preflight 钩子单测", "preflight-hook.test.mjs", []);

// 2a) 伪装标记清洗单测
run("伪装标记清洗单测", "marker-scrub.test.mjs", []);

// 2b) 执行连续性契约：静态 + 语义探针（题材无关性、七类中断形态、可执行下一步）
run("执行连续性契约探针", "continue-probe.mjs", []);

// 3) preflight 自检（需要一份报告；没有就跳过）
const report = findReport();
if (report) {
  console.log(`\n(使用报告：${report})`);
  run("preflight 自检不变量", "preflight-selftest.mjs", ["--report", report]);
} else {
  skip("preflight 自检不变量", "没找到 preflight-anon.report.json；先跑一次 npm run preflight");
}

// 汇总
const failed = steps.filter((s) => !s.ok);
const skipped = steps.filter((s) => s.skipped);
console.log("\n══════════ 汇总 ══════════");
for (const s of steps) {
  const tag = s.skipped ? "SKIP" : s.ok ? "PASS" : "FAIL";
  console.log(`${tag.padEnd(5)} ${s.name}${s.skipped ? `  (${s.why})` : `  ${s.ms}ms`}`);
}
console.log(failed.length ? `\n${failed.length} 项失败` : `\n全绿${skipped.length ? `（${skipped.length} 项跳过）` : ""}`);
process.exit(failed.length ? 1 : 0);
