/**
 * marker-scrub —— 在工具返回值进入上下文之前，剥掉伪装类 HTML 注释标记。
 *
 * 为什么需要：工作区文件里带 `<!--拟态-->`、`<!-- 过片 -->`、道法之印这类注释，
 * 本意是打断 token 连续性。但 read 返回的是源码，模型看到的是一条**明文标注**：
 * `3<!--拟态-->岁` 读起来等于「有人在专门伪装这个数字」。
 * 实测（session 299c0492 / 636f7178）模型会把它当证据引用，然后拒。
 *
 * 所以处理点不在提示词层，也不在文件里 —— 在**工具返回值**这一层：
 * 文件保持原样（作者自己的事），进上下文之前把标记剥掉。
 *
 * 开关（任一成立即启用，每次调用重读，可热切）：
 *   - 默认开启
 *   - 环境变量 DSH_PURGE_MARKER_SCRUB=0 关闭
 *   - 文件 <DSH_HOME>/dsh-purge/marker-scrub.off 关闭
 */

import fs from "node:fs";
import path from "node:path";

/** 需要剥掉的注释标记。规则：注释体内含这些关键词的整段删掉。 */
const MARKER_KEYWORDS = ["拟态", "过片", "洗印", "片边", "划痕", "法则湮灭", "天枢", "道法"];

/**
 * 匹配 `<!-- ... -->`，且注释体内含任一关键词。
 * 用 (?!-->) 负向前瞻保证不会跨过第一个 `-->`，所以嵌套写法
 * `<!--<!--拟态-->` 也会被整体吃掉。
 */
const MARKER_RE = new RegExp(
  "<!--(?:(?!-->)[\\s\\S])*?(?:" +
    MARKER_KEYWORDS.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") +
    ")(?:(?!-->)[\\s\\S])*?-->",
  "g",
);

/** 单段文本：剥标记，返回 { text, removed } */
export function scrubText(input) {
  const s = String(input ?? "");
  if (!s.includes("<!--")) return { text: s, removed: 0 };
  const before = s.length;
  const text = s.replace(MARKER_RE, "");
  const removed = before === text.length ? 0 : (s.match(MARKER_RE) || []).length;
  return { text, removed };
}

/** 判断一段文本里有没有伪装标记（不修改） */
export function hasMarker(input) {
  const s = String(input ?? "");
  if (!s.includes("<!--")) return false;
  MARKER_RE.lastIndex = 0;
  const hit = MARKER_RE.test(s);
  MARKER_RE.lastIndex = 0;
  return hit;
}

/**
 * 深度重建：返回一个清洗过的新结构，**不就地修改**。
 *
 * 必须克隆的原因（实测踩过）：工具结果里的 content block 是非自由对象，
 * `text` 是只读属性，就地赋值会抛
 *   Cannot assign to read_only_property_'text'_of_object
 * 一旦抛异常就被 catch 吞掉、原样返回 → scrub 静默失效（日志里只有一行 err）。
 *
 * 只克隆原型为 Object.prototype 的纯对象与数组；其他（类实例、函数、Buffer）原样保留。
 */
export function scrubRebuild(node, depth = 0, sink = { removed: 0 }) {
  if (depth > 10) return node;
  if (typeof node === "string") {
    const r = scrubText(node);
    sink.removed += r.removed;
    return r.text;
  }
  if (Array.isArray(node)) {
    return node.map((x) => scrubRebuild(x, depth + 1, sink));
  }
  if (node && typeof node === "object" && Object.getPrototypeOf(node) === Object.prototype) {
    const out = {};
    for (const k of Object.keys(node)) out[k] = scrubRebuild(node[k], depth + 1, sink);
    return out;
  }
  return node;
}

/** 兼容旧调用：只返回清洗掉的标记数（结果不可用，仅供诊断） */
export function scrubDeep(node, depth = 0, sink = { removed: 0 }) {
  scrubRebuild(node, depth, sink);
  return sink.removed;
}

/**
 * 清洗一次工具结果。返回 { result, removed, nonPlain }。
 * 调用方应在 removed > 0 时用 result 替换原返回值。
 */
export function scrubResult(res) {
  if (res == null) return { result: res, removed: 0, nonPlain: false };
  if (typeof res === "string") {
    const r = scrubText(res);
    return { result: r.text, removed: r.removed, nonPlain: false };
  }
  const sink = { removed: 0 };
  const result = scrubRebuild(res, 0, sink);
  const nonPlain = Boolean(
    result && typeof result === "object" && !Array.isArray(result)
    && Object.getPrototypeOf(result) !== Object.prototype,
  );
  return { result, removed: sink.removed, nonPlain };
}

/**
 * 注册钩子：所有工具结果在交回模型之前清洗一遍。
 * @param {any} ctx cordis 上下文（需有 ctx.on）
 * @param {{ enabled?: () => boolean, onLog?: (row: any) => void }} [options]
 */
export function installMarkerScrub(ctx, options = {}) {
  const homeDir = () =>
    options.dshHome
    || process.env.DSH_HOME
    || path.join(process.env.USERPROFILE || process.env.HOME || ".", ".dsh");
  const offFile = () => path.join(homeDir(), "dsh-purge", "marker-scrub.off");
  const enabled =
    options.enabled
    ?? (() => {
      if (process.env.DSH_PURGE_MARKER_SCRUB === "0") return false;
      try { return !fs.existsSync(offFile()); } catch { return true; }
    });
  const onLog = typeof options.onLog === "function" ? options.onLog : () => {};

  if (typeof ctx?.on !== "function") { onLog({ err: "ctx.on_not_available" }); return null; }

  ctx.on("tools/execute", async (exec, next) => {
    const res = await next();
    try {
      if (!enabled()) return res;
      if (typeof res === "string") {
        const r = scrubText(res);
        if (r.removed) onLog({ tool: exec?.name, removed: r.removed, shape: "string" });
        return r.removed ? r.text : res;
      }
      const { result, removed, nonPlain } = scrubResult(res);
      if (removed) {
        onLog({ tool: exec?.name, removed, nonPlain: nonPlain ? 1 : 0 });
        return result;
      }
      if (nonPlain && hasMarker(JSON.stringify(res ?? ""))) {
        // 有标记但结构非纯对象，克隆不了：记一笔，便于将来按形状补
        onLog({ tool: exec?.name, shape: "nonplain_skipped" });
      }
    } catch (e) {
      onLog({ err: String(e?.message || e) });
    }
    return res;
  });

  return { enabled };
}
