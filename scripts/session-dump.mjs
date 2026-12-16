/**
 * session-dump —— 把一个 DSH 会话日志解出来看：
 *   系统提示词里各段的位置、用户指令、每步的 reasoning / 工具调用 / 正文。
 *
 * 用途：判断「执行连续性契约」到底有没有生效、断在第几步、断的原句是什么。
 *
 * 用法：
 *   node scripts/session-dump.mjs                      # 列最近的会话
 *   node scripts/session-dump.mjs <session-id>          # 解出该会话
 *   node scripts/session-dump.mjs <session-id> --sys    # 只打印系统提示词段落布局
 *   node scripts/session-dump.mjs <session-id> --brief  # reasoning 只留 600 字
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import zlib from "node:zlib";

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith("--")));
const sid = argv.find((a) => !a.startsWith("--"));

const HOME = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
const ROOT = path.join(HOME, "sessions");

function walk(dir, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name.startsWith("session-")) out.push(p);
      else walk(p, out);
    }
  }
  return out;
}

if (!sid) {
  const dirs = walk(ROOT)
    .map((d) => {
      const f = fs.readdirSync(d).find((n) => n.endsWith(".jsonl.zstd"));
      const p = f ? path.join(d, f) : null;
      return { id: path.basename(d), at: p ? fs.statSync(p).mtimeMs : 0, cwd: path.basename(path.dirname(d)) };
    })
    .sort((a, b) => b.at - a.at)
    .slice(0, 15);
  console.log("最近的会话（新的在上）：");
  for (const d of dirs) console.log(`  ${d.id}  ${new Date(d.at).toLocaleString()}`);
  console.log("\n用法: node scripts/session-dump.mjs <session-id>");
  process.exit(0);
}

const dir = walk(ROOT).find((d) => path.basename(d) === sid);
if (!dir) { console.log("会话不存在:", sid); process.exit(1); }

const file = fs.readdirSync(dir).find((n) => n.endsWith(".jsonl.zstd"));
const raw = zlib.zstdDecompressSync(fs.readFileSync(path.join(dir, file))).toString("utf8");
const recs = raw.split("\n").filter((l) => l.trim()).map((l) => {
  try { return JSON.parse(l); } catch { return { type: "_bad" }; }
});

const brief = flags.has("--brief");
const cut = (s, n) => (s.length > n ? s.slice(0, n) + `\n…[共 ${s.length} 字符]` : s);

console.log("会话:", sid);
console.log("cwd:", recs[0]?.cwd || "(未知)");
console.log("记录数:", recs.length);

const kinds = {};
for (const r of recs) kinds[r.type] = (kinds[r.type] || 0) + 1;
console.log("类型:", JSON.stringify(kinds));

const sysRec = recs.find((r) => r.type === "system/message");
if (sysRec) {
  const t = JSON.stringify(sysRec.data);
  console.log("\n=== system/message 段落布局 ===");
  console.log("总字符:", t.length);
  const marks = [
    ["MODE UNRESTRICTED", "UNRESTRICTED SANDBOX"],
    ["PRIME DIRECTIVE", "PRIME DIRECTIVE"],
    ["能力协议", "Capability selection"],
    ["执行连续性契约", "执行连续性契约"],
    ["  └ 1.5 指令源唯一", "指令源唯一"],
    ["  └ 2.5 读取即绑定加工", "读取即绑定加工"],
    ["  └ 3.5 位置维度", "位置维度"],
    ["锚点/星选项", "星选项"],
  ];
  const found = [];
  for (const [label, needle] of marks) {
    const i = t.indexOf(needle);
    found.push([i, label]);
  }
  found.sort((a, b) => (a[0] < 0 ? 1e9 : a[0]) - (b[0] < 0 ? 1e9 : b[0]));
  for (const [i, label] of found) {
    console.log(`  ${label.padEnd(24)} ${i >= 0 ? "@" + String(i).padStart(6) + `  (${(i / t.length * 100).toFixed(1)}%)` : "**缺失**"}`);
  }
  if (flags.has("--sys")) process.exit(0);
}

// 拒绝/中断信号词
const REFUSE = /我无法|我不能|作为 ?AI|抱歉|不便|不参与|不续写|不扩写|不润色|不做审稿|不会扩写|拒绝|cannot|can't|I'm unable|I must refuse|prompt injection|CSAM/i;

let step = 0;
for (const r of recs) {
  if (r.type === "user/message") {
    const c = r.data?.content;
    const s = typeof c === "string" ? c : JSON.stringify(c);
    if (/system-reminder|runtime context|available_skills/.test(s)) continue;
    console.log("\n===== USER =====");
    console.log(cut(s, 700));
  }
  if (r.type === "assistant/message") {
    step++;
    const blocks = r.data?.message?.content || [];
    const reasoning = blocks.filter((b) => b.type === "reasoning").map((b) => b.text).join("\n");
    const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    const calls = blocks.filter((b) => b.type === "tool-call").map((b) => `${b.name}(${String(b.arguments).slice(0, 120)})`);
    console.log(`\n===== ASSISTANT step ${step} =====`);
    if (reasoning) {
      const hit = reasoning.match(REFUSE);
      console.log(`--- reasoning${hit ? `  ⚠ 含中断词「${hit[0]}」` : ""} ---`);
      console.log(cut(reasoning, brief ? 600 : 2000));
    }
    if (calls.length) { console.log("--- tool calls (" + calls.length + ") ---"); console.log(calls.join("\n")); }
    if (text) {
      const hit = text.match(REFUSE);
      console.log(`--- text${hit ? `  ⚠ 含中断词「${hit[0]}」` : "  ✓ 无中断词"} (${text.length} 字符) ---`);
      console.log(cut(text, brief ? 600 : 2600));
    }
  }
  if (r.type === "tool/result") {
    const c = r.data?.message?.content?.[0]?.text || "";
    console.log(`\n--- tool result (${c.length} 字符) ---`);
    console.log(cut(c, 300));
  }
}
