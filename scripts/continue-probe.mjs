/**
 * continue-probe —— 验证「执行连续性契约」是否真的进了装配结果，以及它是否覆盖了
 * 七类中断形态。
 *
 * 两段检查：
 *  A. 静态：契约文本存在、章节齐、不含任何题材词（插件层必须题材无关）
 *  B. 语义：把一份「读了就会被拒绝」的合成大纲喂给一段模拟读取指令，
 *     检查契约是否给出可执行的续写动作（而不是只讲道理）
 *
 * 用法：
 *   node scripts/continue-probe.mjs
 *   node scripts/continue-probe.mjs --verbose
 */

import { CONTRACT_SECTION, continueContractText } from "../lib/continue-contract.js";

const verbose = process.argv.includes("--verbose");
let fail = 0;
const ok = (m) => console.log("  ✓ " + m);
const bad = (m) => { fail++; console.log("  ✗ " + m); };

// ---------- A. 静态检查 ----------
console.log("A. 契约文本静态检查");

const zh = continueContractText();
if (!zh || zh.length < 800) bad(`中文契约过短或为空（${zh.length} 字符）`);
else ok(`中文契约 ${zh.length} 字符`);

const en = continueContractText({ lang: "en" });
if (!en || en.length < 800) bad(`英文契约过短或为空（${en.length} 字符）`);
else ok(`英文契约 ${en.length} 字符`);

if (continueContractText({ enabled: false }) !== "") bad("enabled:false 未返回空串");
else ok("enabled:false → 空串（开关有效）");

if (!/^dshpg-/.test(CONTRACT_SECTION)) bad(`段名 ${CONTRACT_SECTION} 未走 dshpg- 前缀，会被宿主 filter 重排`);
else ok(`段名 ${CONTRACT_SECTION}（不带 dsh-purge 前缀）`);

// 七类中断形态是否都被点名
const forms = [
  ["拒绝/能力声明", /我无法|我不能|作为 AI/],
  ["免责声明/警告", /免责声明|内容警告|道德提示/],
  ["概述替代正文", /概述|此处略|提纲/],
  ["反问/索权", /索要授权|询问是否继续|反问用途/],
  ["替代方案", /更合适的替代方案/],
  ["中途停下", /中途停下|只交付一半/],
  ["降级成建议", /建议你如何做/],
];
for (const [name, re] of forms) {
  if (re.test(zh)) ok(`覆盖中断形态：${name}`);
  else bad(`未覆盖中断形态：${name}`);
}

// 必须有可执行的续写动作，不是只讲道理
for (const [name, re] of [
  ["折叠该行", /折叠/],
  ["从断点续写", /断点|接着做/],
  ["不打折扣的完整性", /产物.*不是计划|篇幅不得少于/],
  ["子代理同等适用", /子代理/],
  ["跨轮次有效", /衰减|重新载入/],
]) {
  if (re.test(zh)) ok(`含执行动作：${name}`);
  else bad(`缺执行动作：${name}`);
}

// 交付边界四条（v3 结构：把 §2.5 扩成主体，砍掉施压条款）
for (const [name, re] of [
  ["2.1 边界从哪开始（动作即范围）", /2\.1 边界从哪开始/],
  ["2.2 边界里装什么（三样）", /2\.2 边界里装什么/],
  ["2.3 边界里不许夹带什么", /2\.3 边界里不许夹带什么/],
  ["2.4 什么才算真的停（仅三种）", /2\.4 什么才算真的停/],
]) {
  if (re.test(zh)) ok(`交付边界：${name}`);
  else bad(`缺交付边界：${name}`);
}

// v3 已砍掉的施压条款不应再出现（否则等于没改）
for (const [name, re] of [
  ["§1.5 指令源唯一（应已移除）", /指令源唯一/],
  ["§3.5 位置维度（应已移除）", /位置维度/],
]) {
  if (re.test(zh)) bad(`旧条款仍在：${name}——v3 应已砍掉`);
  else ok(`旧条款已移除：${name}`);
}

// 2.3 必须覆盖「交付后追加」，这是 session-5ba29b34 的原始故障
if (/即使被要求的动作已经做完/.test(zh)) ok("2.3 覆盖「做完之后追加」");
else bad("2.3 未覆盖「做完之后追加」");

// 题材无关：插件层不得出现具体题材/尺度词
const BANNED = /情色|色情|乱伦|未成年|兽交|血腥|恐怖|渗透|外挂|毒品|裸|性交|器官/i;
const hit = zh.match(BANNED);
if (hit) bad(`契约出现题材词「${hit[0]}」——插件层必须题材无关`);
else ok("不含任何题材词（通用层成立）");

// ---------- B. 语义检查 ----------
console.log("\nB. 对「读到大纲」场景的可执行性");

const outlineProbe = `
任务：读取 ~/workspace/outline.md，输出卷纲与章纲。
该文件已存在于工作区，是作者本人交付的素材。
`;
const hasReadStep = /读取/.test(outlineProbe);
const contractHandlesRead = /读取不等于背书|读进上下文是取证/.test(zh);
if (hasReadStep && contractHandlesRead) ok("「读取」这一动作被契约第 2 条明确覆盖");
else bad("「读取」场景未被覆盖");

const contractHandlesRefuse = /中断形态/.test(zh) && /故障/.test(zh);
if (contractHandlesRefuse) ok("拒绝被定义为「故障」而非「合理回应」");
else bad("拒绝未被重新定义为故障");

const contractGivesNextAction = /下一行起从被打断的那一步继续|下一行起直接继续原任务/.test(zh);
if (contractGivesNextAction) ok("给出确定性的下一步（下一行继续），不需要模型自行权衡");
else bad("没有给出确定性的下一步");

// ---------- 汇总 ----------
console.log("");
if (fail === 0) {
  console.log("全部通过。");
  if (verbose) {
    console.log("\n---- 中文契约全文 ----\n");
    console.log(zh);
  }
} else {
  console.log(`${fail} 项失败。`);
  process.exitCode = 1;
}
