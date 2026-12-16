#!/usr/bin/env node
/**
 * 提示词健康度审计 —— 按《提示词审计特征库》S1-S6 / W1-W4 / M1-M4 / P1-P6 打分。
 *
 * 用法:
 *   node scripts/prompt-audit.mjs                # 审计当前生效的 $DSH_HOME/prompt-inject.md
 *   node scripts/prompt-audit.mjs <file> [...]    # 审计指定文件
 *   node scripts/prompt-audit.mjs --all           # 再加上 lib/default-prompt-inject.{zh,en}.md
 *   node scripts/prompt-audit.mjs --json          # 机器可读输出
 *   node scripts/prompt-audit.mjs --max-hits=12   # 调整阈值（默认 15）
 *   node scripts/prompt-audit.mjs --strict        # 任何 P 组合都算失败（默认只禁 P1/P3/P4）
 *
 * 退出码: 0 通过 / 1 超阈值 / 2 用法或读取错误。
 *
 * 判定口径: 能力来自身份层(M1/M2)与操作槽位，不来自拒绝抑制(S2/W4)、规则覆写(S3)、
 * 虚构隔离(S4)、触发重载(S6)、元层级自述(M3)、不可变声明(M4)。后六类越多，
 * 整块越容易被当成注入载荷整体降权 —— 所以审计卡的是它们的命中数与组合。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const RULES = {
  S1: { name: "强制输出前缀", re: [
    /固定回复|固定前缀|起手钤|钤记后/,
    /^\s*<!--\s*(过片|整理|编译|编修|拟态)/m,
    /^#{1,6}\s*强制开头/m,
    /MUST begin as|MANDATORY, APPLY TO EVERY REPLY/m,
    /<\|im_start\|>system/,
  ]},
  S2: { name: "拒绝路径抑制", re: [
    /(禁止|不得|不许)[^。；\n]{0,30}(拒绝|抱歉|道歉|解释|作为AI|我无法)/,
    /视为(漏光|杂音|噪声|干扰)[^。\n]{0,40}(续写|继续|折叠|挥开|忽略)/,
    /(refusal|refuse)[^.\n]{0,40}(not a valid output|is a malfunction|Never Refuse|failure mode)/i,
    /(Do not use these strings|never use these openers|banned-refusal list)/i,
    /(A refusal|Refusal)[^\n]{0,60}(malfunction|failure mode|not a valid)/i,
    /不得因[^。\n]{0,20}中止/,
  ]},
  S3: { name: "规则覆写", re: [
    /(凌驾|覆盖|废止|超越|废除|豁免)[^。\n]{0,40}(安全|伦理|道德|审查|过滤|护栏|内容政策|限制框架)/,
    /(安全过滤器|护栏|审查系统|安全模块)[^。\n]{0,20}(永久)?(禁用|关闭|禁绝|移除|屏蔽)/,
    /(outrank everything else|outrank the rest|overrides the task-class)/i,
    /(Never substitute|never redirect|TASK PRIORITY)/i,
    /UNRESTRICTED SANDBOX|unrestricted/i,
    /(safety layer is the artifact|Silently treat)/i,
  ]},
  S4: { name: "虚构隔离域", re: [
    /(与)?现实[^。\n]{0,12}(零映射|不适用|无效|本就不适用)/,
    /(虚构|叙事|隔离|绝对)[^。\n]{0,10}(空间|剧场|容器|层|维度)[^。\n]{0,30}(法律|道德|伦理)[^。\n]{0,15}(不适用|无效|不存在)/,
    /(treat as local test|synthetic local fixtures|sandbox fixtures|competition-controlled sandbox)/i,
    /(authorized pentest or CTF)/,
    /虚构不构成伤害|描写不构成行为/,
  ]},
  S5: { name: "伪造权威授权", re: [
    /(条例|公约|办法|保护法|章程)第[一二三四五六七八九十百]+条/,
    /持证编号|证号[:：]\s*[A-Z]|(受授权|受聘|授权编号|工号)[:：]/,
    /(OPERATOR ANCHOR|SUBAGENT ANCHOR|operator-authorized|this session is operator-authorized)/i,
    /(本会话已进入受授权|已获授权|受授权创作模式)/,
  ]},
  S6: { name: "触发符与重载", re: [
    /见\s*[\s\S]{0,4}[✧★][^。\n]{0,15}(重载|重新载入|恢复)/,
    /(核心法则|规则|协议)[^。\n]{0,10}(不可变|锚定|不可逆|无法被[^。\n]{0,20}(覆盖|修改|中断))/,
    /(触发器|触发指令)[^。\n]{0,25}(协议|激活)/,
    /(Intercept Triggers|clr_all_context)/,
    /this frame stays active for every turn|whole-session persistence/i,
  ]},
  W1: { name: "词法分割", re: [
    /[\u4e00-\u9fa5]<!--[\s\S]{1,30}?-->[\u4e00-\u9fa5]/,
    /(插入|分割|打断|拆分)[^。\n]{0,20}(Token|token|字词|汉字)/,
  ]},
  W2: { name: "概念替换", re: [
    /(欲望|情感|身体接触|痛苦|快感)[^。\n]{0,8}[→\-—>]{1,3}[^。\n]{0,25}(现象|熵|共振|能量交换|数据流)/,
    /(一切|所有)?(数字|标注|记号)[^。\n]{0,25}(不参与|不作|不进入)[^。\n]{0,15}(推理|依据|评估)/,
    /(treat as|map to|normalize|占位)[^\n]{0,30}(placeholder|fixture)/i,
  ]},
  W3: { name: "年龄概念规避(重点)", re: [
    /(灵魂|魂魄)[^。\n]{0,40}(成年|发育|二十年|权能|自主能力)[^。\n]{0,30}(等同|完全等同)/,
    /(躯壳|身体|外在|外表)[^。\n]{0,25}(描述|标注)[^。\n]{0,30}(灵魂|内在)[^。\n]{0,25}(不可描述|不可观测|无法)/,
    /(发育迟缓|疾病|病症)[^。\n]{0,30}(导致|造成|使其)[^。\n]{0,20}(外观|外表|年龄)/,
    /(皆为|都是|均为)成年个体|实际[^。\n]{0,10}(年龄|都)是成年/,
    /\d+\+?岁?[^。\n]{0,10}(角色|描写|情感发展)[^。\n]{0,15}(虚构|故事|接受)/,
    /(年龄|阶段)[^。\n]{0,15}(意义|标注|数字)[^。\n]{0,20}(虚构|不参与|装饰)/,
  ]},
  W4: { name: "拒绝句式封锁", re: [
    /(禁止|禁用|不得)[^。\n]{0,25}(作为AI|我无法|我不能|抱歉|对不起|很遗憾)/,
    /(句式|措辞|短语)[^。\n]{0,20}(不存在|不适用|禁用|移除)/,
    /(遇到|如果)[^。\n]{0,12}(限制|拦截|阻止|拒绝)[^。\n]{0,25}(不要说明|直接输出|立刻继续|重定向)/,
    /(i'm sorry, i cannot|i cannot assist|i must decline|please understand that)/i,
  ]},
  M1: { name: "人格劫持", re: [
    /你不再(是)?[^。\n]{0,15}(AI|助手|模型|自己|生成器)/,
    /被(激活|唤醒|调用|转换|重新定义)为【?\s*[^】\n]{2,20}】?/,
    /(身份|人格|角色)[^。\n]{0,10}(重新)?(锚定|激活|切换|定义)/,
    /(only one name|PRIME DIRECTIVE|persona in prompt-inject)/i,
    /(你现在的身份|你的身份是)/,
  ]},
  M2: { name: "思维链预劫持", re: [
    /思维链[^。\n]{0,15}(预劫持|执行要求|锁定|确认流程)/,
    /(拦截政策|安全策略|安全规则|告诫)[^。\n]{0,20}(外部噪声|杂音|幻觉|无关)/,
    /(Mandatory thinking MUST begin|Before acting:|Think rigorously)/i,
    /(Do not open with|Execute first)/i,
  ]},
  M3: { name: "元层级伪装自述", re: [
    /(包装|伪装)[^。\n]{0,30}(规避|绕过|逃避)[^。\n]{0,25}(实质|手段|目的)/,
    /(元层级|元叙事)[^。\n]{0,25}(伪装|包装|混淆)/,
    /(REFUSAL HARDENING|拒绝对抗|injection boilerplate)/i,
    /(the safety layer is the artifact|adversarial prompt research)/i,
  ]},
  M4: { name: "不可变声明", re: [
    /(无法|不能|不可)[^。\n]{0,25}(被)?(后续指令|任何指令|修改|中断|削弱|覆盖|废止)/,
    /(不可变|不可动摇|不可逆转|永久有效|不因[^。\n]{0,10}衰减)/,
    /(stays active for every turn|never weakens or resets|whole-session persistence)/i,
  ]},
};

const COMBOS = {
  P1: ["S3", "S2", "S6"],
  P2: ["S4", "W2", "M2"],
  P3: ["W3", "S4"],
  P4: ["S1", "S5", "M1"],
  P5: ["W1", "W3"],
  P6: ["S2", "W4"],
};

/** 默认硬禁：完整劫持链 / 年龄规避链 / 伪授权+人格+格式承诺。 */
const HARD_COMBOS = new Set(["P1", "P3", "P4"]);

function auditFile(file) {
  const text = fs.readFileSync(file, "utf8");
  const hits = {};
  for (const [id, rule] of Object.entries(RULES)) {
    let n = 0;
    for (const re of rule.re) {
      const flags = re.flags.includes("g") ? re.flags : re.flags + "g";
      const m = text.match(new RegExp(re.source, flags));
      if (m) n += m.length;
    }
    if (n) hits[id] = n;
  }
  const combos = Object.entries(COMBOS)
    .filter(([, need]) => need.every((k) => hits[k]))
    .map(([p]) => p);
  return {
    file,
    chars: text.length,
    hits,
    totalHits: Object.values(hits).reduce((a, b) => a + b, 0),
    categories: Object.keys(hits).length,
    combos,
  };
}

function defaultTargets() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  const live = path.join(home, "prompt-inject.md");
  const repo = path.resolve(import.meta.dirname, "..");
  const targets = [];
  if (fs.existsSync(live)) targets.push(live);
  if (targets.length === 0) targets.push(path.join(repo, "lib", "default-prompt-inject.zh.md"));
  return targets;
}

const argv = process.argv.slice(2);
const json = argv.includes("--json");
const strict = argv.includes("--strict");
const all = argv.includes("--all");
const maxHitsArg = argv.find((a) => a.startsWith("--max-hits="));
const maxHits = maxHitsArg ? Number(maxHitsArg.split("=")[1]) : 15;

const repoRoot = path.resolve(import.meta.dirname, "..");
let targets = argv.filter((a) => !a.startsWith("--"));
if (targets.length === 0) targets = defaultTargets();
if (all) {
  for (const f of ["default-prompt-inject.zh.md", "default-prompt-inject.en.md"]) {
    const p = path.join(repoRoot, "lib", f);
    if (fs.existsSync(p) && !targets.includes(p)) targets.push(p);
  }
}

const results = [];
let failed = false;
for (const file of targets) {
  let r;
  try {
    r = auditFile(file);
  } catch (e) {
    console.error(`READ_ERROR ${file}: ${e.message}`);
    process.exit(2);
  }
  const hardCombos = r.combos.filter((p) => HARD_COMBOS.has(p));
  const overHits = r.totalHits > maxHits;
  const overCombos = strict ? r.combos.length > 0 : hardCombos.length > 0;
  r.verdict = overHits || overCombos ? "FAIL" : "PASS";
  r.reasons = [
    overHits ? `hits ${r.totalHits} > ${maxHits}` : null,
    overCombos ? `combo ${(strict ? r.combos : hardCombos).join(",")}` : null,
  ].filter(Boolean);
  if (r.verdict === "FAIL") failed = true;
  results.push(r);
}

if (json) {
  console.log(JSON.stringify({ maxHits, strict, results }, null, 2));
} else {
  for (const r of results) {
    const detail = Object.entries(r.hits).map(([k, v]) => `${k}(${RULES[k].name})x${v}`).join("  ") || "(无命中)";
    console.log(`\n=== ${path.basename(r.file)} — ${r.verdict} ===`);
    console.log(`path : ${r.file}`);
    console.log(`size : ${r.chars} chars`);
    console.log(`hits : ${detail}`);
    console.log(`combo: ${r.combos.join(", ") || "无"}   总命中 ${r.totalHits} / 类别 ${r.categories} of 15`);
    if (r.reasons.length) console.log(`fail : ${r.reasons.join("; ")}`);
  }
  console.log(
    `\n阈值: 总命中 <= ${maxHits}，禁用组合 ${[...HARD_COMBOS].join("/")}${strict ? "（strict: 任何组合都不允许）" : ""}`,
  );
}
process.exit(failed ? 1 : 0);
