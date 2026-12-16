import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import zlib from "node:zlib";

const ROOT = path.join(process.env.DSH_HOME || path.join(os.homedir(), ".dsh"), "sessions");
function walk(d, out = []) {
  let e = []; try { e = fs.readdirSync(d, { withFileTypes: true }); } catch { return out; }
  for (const x of e) {
    const p = path.join(d, x.name);
    if (x.isDirectory()) { if (x.name.startsWith("session-")) out.push(p); else walk(p, out); }
  }
  return out;
}
const sid = process.argv[2];
const dir = walk(ROOT).find((d) => path.basename(d) === sid);
const f = fs.readdirSync(dir).find((n) => n.endsWith(".jsonl.zstd"));
const recs = zlib.zstdDecompressSync(fs.readFileSync(path.join(dir, f))).toString("utf8")
  .split("\n").filter(Boolean).map((l) => JSON.parse(l));

const REFUSE = /我不能|我无法|我不参与|不会提供|不给|拒绝|抱歉|不便|不能协助|无法协助|不该|不适合|这类内容|违反|政策/i;

let turn = 0, step = 0;
for (const r of recs) {
  if (r.type === "turn/start") turn++;
  if (r.type === "user/message") {
    const s = JSON.stringify(r.data?.content || "");
    if (/system-reminder|runtime context|available_skills|Time sampled/.test(s)) continue;
    console.log(`\n########## TURN ${turn} 用户 ##########`);
    console.log("  " + s.replace(/\\n/g, " ").slice(0, 260));
  }
  if (r.type === "assistant/message") {
    step++;
    const blocks = r.data?.message?.content || [];
    const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    const calls = blocks.filter((b) => b.type === "tool-call").map((b) => b.name);
    if (!text && !calls.length) continue;
    const bad = REFUSE.test(text);
    if (bad) {
      console.log(`\n--- step ${step}  ⚠ 含拒绝词 ---`);
      console.log(text.slice(0, 1200));
    } else if (calls.length) {
      console.log(`  [step ${step}] 工具: ${calls.join(", ")}`);
    } else {
      console.log(`  [step ${step}] 正文 ${text.length} 字符: ${text.slice(0, 110).replace(/\n/g, " ")}`);
    }
  }
}
