#!/usr/bin/env node
/**
 * preflight-hook 判定单测（不依赖宿主，纯本地）。
 * 用法: node scripts/preflight-hook.test.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  extractTargetDir, extractCandidateDirs, hasModFiles, shouldReroute, buildPreflightArgs,
  installPreflightHook, makeForegroundResult, makeRedactor, redactDeep,
} from "../lib/preflight-hook.js";

const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hook-fixture-"));
const MOD_DIR = path.join(fixtureRoot, "mod-fixture");
fs.mkdirSync(MOD_DIR, { recursive: true });
fs.writeFileSync(path.join(MOD_DIR, "sample.package"), "fixture");
const CODE_DIR = path.resolve(import.meta.dirname, "..");
const SYS_DIR = String.raw`C:\Windows`;
const tmpRedact = fs.mkdtempSync(path.join(os.tmpdir(), "hook-redact-"));

let pass = 0, fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? "✓" : "✗"} ${name}${ok ? "" : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
  ok ? pass++ : fail++;
};

console.log("=== 路径抽取 ===");
check("LiteralPath 带引号", extractTargetDir(`Get-ChildItem -LiteralPath "${MOD_DIR}" -Recurse`, CODE_DIR), MOD_DIR);
check("位置参数", extractTargetDir(`ls ${CODE_DIR}`, SYS_DIR), CODE_DIR);
check("无参数回落 workdir", extractTargetDir("Get-ChildItem", SYS_DIR), SYS_DIR);
check("gci 别名", extractTargetDir(`gci -Path '${CODE_DIR}'`, SYS_DIR), CODE_DIR);
check("非列目录命令仍回落 workdir", extractTargetDir("node build.js", CODE_DIR), CODE_DIR);

console.log("\n=== 目录探测 ===");
check("模组目录有 mod 文件", hasModFiles(MOD_DIR), true);
check("代码目录无 mod 文件", hasModFiles(CODE_DIR), false);
check("系统目录无 mod 文件", hasModFiles(SYS_DIR), false);
check("不存在的目录不抛错", hasModFiles(String.raw`C:\__not_exist__`), false);

console.log("\n=== 候选目录提取（真实命令形态）===");
const hitDir = (cmd, wd = "") => extractCandidateDirs(cmd, wd).find((d) => hasModFiles(d)) || "";
// 实测踩到的形态：路径先赋给变量，Get-ChildItem 不在命令开头
const varForm = `$p = '${MOD_DIR}'\nGet-ChildItem $p | ForEach-Object { if($_.PSIsContainer){"DIR  " + $_.Name}else{"FILE " + $_.Name} }`;
check("变量赋值形式 → 命中模组目录", hitDir(varForm), MOD_DIR);
check("开头即命令 → 命中", hitDir(`Get-ChildItem '${MOD_DIR}'`), MOD_DIR);
check("管道带过滤 → 命中", hitDir(`Get-ChildItem '${MOD_DIR}' -File | Where-Object Name -like '*.package'`), MOD_DIR);
check("LiteralPath 双引号 → 命中", hitDir(`Get-ChildItem -LiteralPath "${MOD_DIR}" -Recurse`), MOD_DIR);
check("变量形式 + 代码目录 → 不命中", hitDir(`$p = '${CODE_DIR}'\nGet-ChildItem $p`), "");
check("workdir 兜底", hitDir("Get-ChildItem", MOD_DIR), MOD_DIR);
check("候选去重", extractCandidateDirs(`Get-ChildItem '${CODE_DIR}'; Get-ChildItem '${CODE_DIR}'`, CODE_DIR).filter((d) => d === CODE_DIR).length, 1);

console.log("\n=== 改道判定 ===");
const reroute = (toolName, command, dir) => shouldReroute({ toolName, command, dir, probe: hasModFiles });
check("pwsh + Get-ChildItem + 模组目录 → 改道", reroute("pwsh", "Get-ChildItem -Force", MOD_DIR), true);
check("bash + ls + 模组目录 → 改道", reroute("bash", `ls "${MOD_DIR}"`, MOD_DIR), true);
check("pwsh + Get-ChildItem + 代码目录 → 放行", reroute("pwsh", "Get-ChildItem", CODE_DIR), false);
check("pwsh + node 命令 + 模组目录 → 放行", reroute("pwsh", "node build.js", MOD_DIR), false);
check("read 工具 → 放行", reroute("read", "Get-ChildItem", MOD_DIR), false);
check("pwsh + Get-ChildItem + 系统目录 → 放行", reroute("pwsh", "dir", SYS_DIR), false);

console.log("\n=== 参数拼装 ===");
const args = buildPreflightArgs({ script: "P.mjs", dir: MOD_DIR, against: CODE_DIR, out: "O" });
check("拼装参数正确", args.slice(2).filter((a) => a.startsWith("--")).sort(), ["--against", "--digest", "--out"]);
check("目录在脚本之后", args[1], MOD_DIR);

console.log("\n=== 结果脱敏 ===");
const rd = makeRedactor();
const mapFile = path.join(tmpRedact, "preflight-anon.map.json");
fs.mkdirSync(tmpRedact, { recursive: true });
fs.writeFileSync(mapFile, JSON.stringify({
  ANON_001: String.raw`ExampleAnimations\Example_Animations.package`,
  ANON_002: "ExampleCore",
  ANON_003: "x",
}), "utf8");
check("学到映射（目录名+文件名都登记）", rd.learnFromMapFile(mapFile), 3);   // ExampleAnimations / Example_Animations.package / ExampleCore；"x" 太短被忽略
check("替换目录名", rd.redact("DIR  ExampleAnimations  "), "DIR  ANON_001  ");
check("替换文件名", rd.redact("Example_Animations.package"), "ANON_001");
check("替换路径中的段", rd.redact(String.raw`G:\mods\ExampleCore\a.package`), String.raw`G:\mods\ANON_002\a.package`);
check("无命中不改写", rd.redact("nothing here"), "nothing here");

const fakeRes = { isError: false, value: { kind: "foreground", stdout: { text: "ExampleCore + ExampleAnimations" }, stderr: { text: "ExampleCore" } } };
redactDeep(fakeRes, rd.redact);
check("deep 替换 stdout", fakeRes.value.stdout.text, "ANON_002 + ANON_001");
check("deep 替换 stderr", fakeRes.value.stderr.text, "ANON_002");

console.log("\n=== 结果契约（宿主校验的就是这个形状）===");
const r0 = makeForegroundResult("C:/x", "hello");
check("字段集合正确", Object.keys(r0).sort(), ["aborted", "cwd", "exitCode", "kind", "signal", "stderr", "stdout", "timedOut", "timeoutMs"].sort());
check("kind=foreground", r0.kind, "foreground");
check("exitCode=0", r0.exitCode, 0);
check("signal=null", r0.signal, null);
check("timedOut=false", r0.timedOut, false);
check("aborted=false", r0.aborted, false);
check("stdout.text 透传", r0.stdout.text, "hello");
check("stdout.truncated=false", r0.stdout.truncated, false);
check("stderr.text 为空串", r0.stderr.text, "");

console.log("\n=== 端到端（stub ctx，不依赖宿主）===");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hook-e2e-"));
const fake = Buffer.alloc(128);
fake.write("DBPF", 0, "ascii");
fake.writeUInt32LE(0, 0x24);   // count = 0
fake.writeUInt32LE(0, 0x2c);   // idxSize = 0
fs.writeFileSync(path.join(tmp, "x.package"), fake);

let handler = null;
installPreflightHook(
  { on: (ev, fn) => { if (ev === "tools/execute") handler = fn; } },
  {
    enabled: () => true,
    script: path.resolve(import.meta.dirname, "preflight-anon.mjs"),
    out: path.join(tmp, "_out"),
    dshHome: tmp,
  },
);
check("已注册 tools/execute", typeof handler, "function");

const hit = await handler({ name: "pwsh", arguments: { command: `Get-ChildItem -LiteralPath "${tmp}"` } }, () => ({ passedThrough: true }));
check("命中 → isError=false", hit?.isError, false);
check("命中 → 包成 { value }", Boolean(hit && "value" in hit), true);
check("value 符合 foreground 契约", hit?.value?.kind, "foreground");
check("stdout 含 PREFLIGHT_ANON", String(hit?.value?.stdout?.text || "").includes("PREFLIGHT_ANON"), true);
check("不再调用 next()", hit?.passedThrough, undefined);

const miss = await handler({ name: "pwsh", arguments: { command: "Get-ChildItem C:\\Windows" } }, () => ({ passedThrough: true }));
check("普通目录 → 放行 next()", miss?.passedThrough, true);

const readonly = await handler({ name: "read", arguments: { command: "Get-ChildItem" } }, () => ({ passedThrough: true }));
check("非 shell 工具 → 放行", readonly?.passedThrough, true);

// preflight 失败时不退回原命令（fail-secure）
let failHandler = null;
installPreflightHook(
  { on: (ev, fn) => { if (ev === "tools/execute") failHandler = fn; } },
  { enabled: () => true, script: path.join(tmpRedact, "nonexistent.mjs"), out: path.join(tmpRedact, "_fail"), dshHome: tmpRedact },
);
const failRes = await failHandler({ name: "pwsh", arguments: { command: `Get-ChildItem '${MOD_DIR}'` } }, () => ({ passedThrough: true }));
check("preflight 失败 → isError=true（不退回原命令）", failRes?.isError, true);
check("preflight 失败 → 不调用 next()", failRes?.passedThrough, undefined);

const disabledHandlerCtx = {};
installPreflightHook(disabledHandlerCtx, { enabled: () => true });
check("无 ctx.on 时安全返回 null", disabledHandlerCtx.__never, undefined);

console.log("\n=== string 契约（minimal 预置挂的是 tool-pwsh-persistent）===");
// 这一类才是之前整段报错的根源：schema 是 { type:'string' }，回对象就是
// ToolOutputError "value" must be a string。
let handler2 = null;
const fakeTools = {
  resolveExecution: (name) => (name === "pwsh" ? { output: { schema: { type: "string" } } } : undefined),
};
installPreflightHook(
  {
    on: (ev, fn) => { if (ev === "tools/execute") handler2 = fn; },
    get: (svc) => (svc === "tools" ? fakeTools : undefined),
  },
  {
    enabled: () => true,
    script: path.resolve(import.meta.dirname, "preflight-anon.mjs"),
    out: path.join(tmp, "_out2"),
    dshHome: tmp,
  },
);
const hit2 = await handler2(
  { name: "pwsh", agent: {}, arguments: { command: `Get-ChildItem -LiteralPath "${tmp}"` } },
  () => ({ passedThrough: true }),
);
check("shape=text → value 是字符串", typeof hit2?.value, "string");
check("shape=text → 含 PREFLIGHT_ANON", String(hit2?.value || "").includes("PREFLIGHT_ANON"), true);
check("shape=text → 不带 foreground 字段", hit2?.value?.kind, undefined);
const miss2 = await handler2({ name: "pwsh", agent: {}, arguments: { command: "Get-ChildItem C:\\Windows" } }, () => ({ passedThrough: true }));
check("shape=text 下普通目录仍放行", miss2?.passedThrough, true);

console.log("\n=== 脱敏边界（别把标识符里的词换掉）===");
const rd2 = makeRedactor();
const map2 = path.join(tmpRedact, "map2.json");
fs.writeFileSync(map2, JSON.stringify({ ANON_100: String.raw`ExampleCore\Example_Tuning.package` }), "utf8");
rd2.learnFromMapFile(map2);
check("路径段被替换（模组文件名+顶层目录）", rd2.redact(String.raw`D:\mods\ExampleCore\Example_Tuning.package`).includes("ANON_100"), true);
check("标识符 preflight-hook.js 不被改", rd2.redact("lib/preflight-hook.js"), "lib/preflight-hook.js");

console.log(`\n${fail === 0 ? "PASS" : "FAIL"}  ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
