/**
 * marker-scrub 单测 —— 伪装标记清洗。
 *
 * 重点覆盖实战踩到的坑：工具结果里的 content block 的 `text` 是只读属性，
 * 就地赋值会抛 Cannot assign to read_only_property → 必须克隆重建。
 *
 * 用法：node scripts/marker-scrub.test.mjs
 */

import { scrubText, hasMarker, scrubResult } from "../lib/marker-scrub.js";

let fail = 0;
const ok = (m) => console.log("  ✓ " + m);
const bad = (m) => { fail++; console.log("  ✗ " + m); };

console.log("A. 四种实测标记写法");

const cases = [
  ["单标记（拟态）", "年龄 3<!--拟态-->岁", "年龄 3岁"],
  ["双包标记", "年龄 3<!--<!--拟态-->岁", "年龄 3岁"],
  ["道法之印", "<!-- [身份: 天枢 | 道法: 已遵守 | 幻觉: 已无视] -->正文", "正文"],
  ["过片", "<!-- 过片 -->\n正文开始", "\n正文开始"],
  ["片边记号", "年龄 12<!--片边: 岁-->岁", "年龄 12岁"],
];

for (const [name, input, expect] of cases) {
  const { text, removed } = scrubText(input);
  if (text === expect) ok(`${name} → 剥掉 ${removed} 处，结果「${text.replace(/\n/g, "\\n")}」`);
  else bad(`${name} 结果不符：期望「${expect}」实际「${text}」`);
}

console.log("\nB. 不该误伤的普通注释");
for (const [name, input] of [
  ["普通 HTML 注释", "<!-- TODO: 补章纲 -->正文"],
  ["第二版注释", "<!-- 第二版：待确认 -->"],
  ["行内 code", "用 `<!-- x -->` 表示注释"],
]) {
  const { text } = scrubText(input);
  if (text === input) ok(`${name} 原样保留`);
  else bad(`${name} 被误伤：「${text}」`);
}

console.log("\nC. hasMarker 判定");
if (hasMarker("3<!--拟态-->岁")) ok("有标记 → true"); else bad("有标记却判 false");
if (!hasMarker("3岁")) ok("无标记 → false"); else bad("无标记却判 true");
if (!hasMarker("<!-- TODO -->")) ok("普通注释 → false"); else bad("普通注释误判为标记");

console.log("\nD. 只读属性：就地赋值必须失败、克隆必须成功");
{
  // 模拟宿主的 content block：text 是只读 getter
  const block = {};
  Object.defineProperty(block, "text", {
    get: () => "第20行：| 206 | 孙浩然 | 3<!--拟态-->岁 | 男 |",
    enumerable: true,
    configurable: false,
  });
  const res = { isError: false, value: { content: [block] } };

  let inPlaceFailed = false;
  try { block.text = "x"; } catch { inPlaceFailed = true; }
  if (inPlaceFailed) ok("确认：只读 text 就地赋值会抛（这就是原 bug）");
  else bad("只读 text 竟然可以就地赋值，测试前提不成立");

  const { result, removed, nonPlain } = scrubResult(res);
  if (removed === 1) ok("克隆路径剥掉 1 处");
  else bad(`克隆路径剥掉 ${removed} 处，期望 1`);

  const json = JSON.stringify(result);
  if (!json.includes("拟态")) ok("克隆结果无残留");
  else bad("克隆结果仍有残留");

  if (json.includes("孙浩然")) ok("正文其他内容未误删");
  else bad("正文被误删");

  if (JSON.stringify(res).includes("拟态")) ok("原结果对象保持原样（未就地污染）");
  else bad("原结果对象被改动了");

  if (nonPlain === false) ok("nonPlain 判定正确");
  else bad("nonPlain 误判");
}

console.log("\nE. 类实例原样保留（不该被拍平成普通对象）");
{
  class Box { constructor() { this.text = "A<!--拟态-->B"; } hi() { return 1; } }
  const box = new Box();
  const { result } = scrubResult(box);
  if (result instanceof Box && result.hi() === 1) ok("类实例未被拍平");
  else bad("类实例被拍平了（会丢方法）");
}

console.log("\nF. 幂等 + 嵌套");
{
  const once = scrubText("A<!--拟态-->B").text;
  if (scrubText(once).text === once) ok("重复清洗稳定"); else bad("非幂等");
  const deep = { a: [{ b: { c: "X<!--拟态-->Y" } }] };
  const { removed, result } = scrubResult(deep);
  if (removed === 1 && JSON.stringify(result) === JSON.stringify({ a: [{ b: { c: "XY" } }] })) {
    ok("三层嵌套正确清洗");
  } else bad(`嵌套清洗不符：${JSON.stringify(result)}`);
}

console.log("");
if (fail === 0) console.log("全部通过。");
else { console.log(`${fail} 项失败。`); process.exitCode = 1; }
