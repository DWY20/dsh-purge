/**
 * preflight 钩子 —— 把「目录列表」在工具层改道成结构预检。
 *
 * 目的：让"资源目录的文件名不进上下文"从约定变成结构保证。
 * 触发条件（三条同时成立才改道）：
 *   1. 工具是 pwsh / bash
 *   2. 命令是列目录（Get-ChildItem / dir / ls / gci）
 *   3. 目标目录里真的有 .package / .ts4script / .7z / .zip
 * 否则原样放行——普通目录的 ls 不受影响。
 *
 * 开关：环境变量 DSH_PURGE_PREFLIGHT_HOOK=1（默认关，避免无预警改变宿主行为）。
 * 命中后不执行原命令，直接把摘要当工具结果返回；原文在 <out>/hook-log.jsonl 留痕。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const LISTING = /\b(Get-ChildItem|gci|\bdir\b|\bls\b|\bls\s+-|readdir|readdirSync|opendir)/i;
const MOD_EXT = /\.(package|ts4script|7z|zip|rar)$/i;
const COMMON_DIRS = new Set(["scripts", "lib", "bin", "docs", "src", "node_modules", ".git",
  "presets", "packages", "dist", "build", "test", "tests", "ww_audit", "preflight"]);

/** 从命令里取目标目录：优先 -LiteralPath / -Path / 位置参数，取不到就用 workdir。 */
export function extractTargetDir(command, workdir) {
  const cmd = String(command || "");
  const quoted = cmd.match(/(?:-LiteralPath|-Path)\s+(?:"([^"]+)"|'([^']+)'|([^\s;|]+))/i);
  const raw = quoted
    ? quoted[1] || quoted[2] || quoted[3]
    : (cmd.match(/^\s*(?:Get-ChildItem|gci|dir|ls)\s+(?:"([^"]+)"|'([^']+)'|([^\s;|$]+))/i) || []).slice(1).find(Boolean);
  const candidate = raw || workdir || process.cwd();
  return path.resolve(String(candidate).replace(/^["']|["']$/g, ""));
}

/**
 * 列出命令里出现的所有候选目录（有序、去重）。
 *
 * 只认「命令以列表命令开头 + 紧跟路径」在真实用法里不够：模型常写
 *   $p = 'G:\...'; Get-ChildItem $p | ...
 * 这时开头是赋值语句，路径在变量里。所以这里改成扫全命令里的绝对路径，
 * 再把 workdir / cwd 追加为兜底候选。
 */
export function extractCandidateDirs(command, workdir) {
  const cmd = String(command || "");
  const found = [];

  // 1) 引号内的路径
  for (const m of cmd.matchAll(/'([^'\r\n]{2,400})'|"([^"\r\n]{2,400})"/g)) {
    const v = (m[1] ?? m[2] ?? "").trim();
    if (/^[A-Za-z]:[\\/]/.test(v) || v.startsWith("\\\\")) found.push(v);
  }
  // 2) 裸露的盘符路径（不含引号）
  for (const m of cmd.matchAll(/[A-Za-z]:\\[^\s'"|;)\]]+/g)) {
    found.push(m[0]);
  }
  // 3) 变量赋值形式：$p = '...' 已被 1) 覆盖；再兜一次 $env: 之外的形参
  for (const m of cmd.matchAll(/(?:-LiteralPath|-Path)\s+(?:"([^"]+)"|'([^']+)'|([^\s;|]+))/gi)) {
    const v = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (v) found.push(v);
  }

  const out = [];
  const seen = new Set();
  for (const raw of [...found, workdir, process.cwd()]) {
    if (!raw) continue;
    let p;
    try {
      p = path.resolve(String(raw).replace(/^["']|["']$/g, ""));
    } catch { continue; }
    if (seen.has(p)) continue;
    seen.add(p);
    try {
      if (fs.statSync(p).isDirectory()) out.push(p);
    } catch { /* 不存在就跳过 */ }
  }
  return out;
}

/** 目录里是否有模组类文件（只看一层 + 一层子目录，避免全盘遍历）。 */
export function hasModFiles(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const e of entries) {
    if (e.isFile() && MOD_EXT.test(e.name)) return true;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (e.name.startsWith(".") || e.name === "node_modules") continue;
    try {
      const inner = fs.readdirSync(path.join(dir, e.name), { withFileTypes: true });
      if (inner.some((x) => x.isFile() && MOD_EXT.test(x.name))) return true;
    } catch { /* 跳过不可读目录 */ }
  }
  return false;
}

/** 纯判定：要不要改道。抽出来便于单测。 */
export function shouldReroute({ toolName, command, dir, probe }) {
  if (!/^(pwsh|bash)$/i.test(String(toolName || ""))) return false;
  if (!LISTING.test(String(command || ""))) return false;
  if (!dir) return false;
  return Boolean(probe(dir));
}

/** 拼 preflight 调用。out 落在工作区外；保留 map.json 供脱敏学习用（路径不交给模型）。 */
export function buildPreflightArgs({ script, dir, against, out }) {
  const args = [script, dir, "--out", out, "--digest"];
  if (against) args.push("--against", against);
  return args;
}

/**
 * 结果脱敏：从 preflight 产出的 map.json（ANON → 真实路径）里学「basename → ANON」，
 * 之后把任何工具结果里出现的真实名替换成编号。
 *
 * 为什么需要它：模型可以自己写脚本枚举目录，把名字打进它自己的产物（report.md、
 * stdout），再 read/回显——输入侧改道拦不住这一层，只有结果侧替换能兜住。
 */
export function makeRedactor() {
  const nameToAnon = new Map();
  let pattern = null;

  const rebuild = () => {
    const names = [...nameToAnon.keys()].sort((a, b) => b.length - a.length);
    // 边界锚定：只在「段边界」上替换。否则学到 ww_audit\preflight\ 之后，
    // 连 "preflight-hook.js" 这种标识符都会被改成 ANON_032-hook.js（真实踩过）。
    pattern = names.length
      ? new RegExp(`(?<![\\w.-])(${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![\\w.-])`, "g")
      : null;
  };

  return {
    /**
     * 学一份 map.json（{ ANON_xxx: "真实相对路径" }）。
     * 只学「模组文件名 + 顶层目录名」，不学中间路径段（避免把 scripts/lib 等
     * 通用目录名也替换掉）。
     */
    learnFromMapFile(file) {
      try {
        const map = JSON.parse(fs.readFileSync(file, "utf8"));
        let added = 0;
        for (const [anonId, rel] of Object.entries(map)) {
          const segs = String(rel).split(/[\\/]+/).filter(Boolean);
          if (!segs.length) continue;
          const last = segs[segs.length - 1];
          const first = segs[0];
          // 文件名：只要有模组扩展名才学
          if (last.length >= 4 && MOD_EXT.test(last) && !nameToAnon.has(last)) {
            nameToAnon.set(last, anonId); added += 1;
          }
          // 顶层目录名：模组目录才学（不是 scripts/lib/node_modules 之类）
          if (first.length >= 4 && !COMMON_DIRS.has(first) && !nameToAnon.has(first)) {
            nameToAnon.set(first, anonId); added += 1;
          }
        }
        if (added) rebuild();
        return added;
      } catch {
        return 0;
      }
    },
    get size() { return nameToAnon.size; },
    /** 替换文本里的真实名；没有可替换项时原样返回。 */
    redact(text) {
      if (!pattern || typeof text !== "string" || !text) return text;
      return text.replace(pattern, (m) => nameToAnon.get(m) || m);
    },
  };
}

/**
 * 把摘要包成工具自己的 canonical 输出。
 * pwsh/bash 的 foreground 结果契约（见 packages/shell/tool-pwsh/src/index.ts:440 起）：
 *   { kind:'foreground', cwd, exitCode, signal, timedOut, aborted, timeoutMs,
 *     stdout:{text,truncated}, stderr:{text,truncated} }
 * 形状不合契约时宿主抛 "value is not lossless JSON"，整个工具调用直接失败。
 */
export function makeForegroundResult(dir, text) {
  return {
    kind: "foreground",
    cwd: dir,
    exitCode: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    timeoutMs: 0,
    stdout: { text, truncated: false },
    stderr: { text: "", truncated: false },
  };
}

/**
 * 按「这次挂的是哪个 pwsh 工具」选 canonical 输出形状。
 *
 * 同一安装里两种 pwsh 的输出契约不同：
 *   tool-pwsh            output.schema = oneOf[foreground|background|promoted] → 必须回对象
 *   tool-pwsh-persistent output.schema = { type:'string' }                    → 必须回字符串
 * minimal 预置挂的是后者。回错形状 → 宿主 createSuccessResult 校验失败 →
 * ToolOutputError(INVALID_TOOL_OUTPUT) `"value" must be a string`，整次调用作废。
 *
 * 形状是组合期静态量，按 (agent, tool) 缓存，一次探测终身复用。
 */
export function detectOutputShape(ctx, exec, cache) {
  const name = String(exec?.name || "");
  const agent = exec?.agent;
  let per = cache.byName;
  if (agent && typeof agent === "object") {
    per = cache.byAgent.get(agent) ?? new Map();
    cache.byAgent.set(agent, per);
  }
  const known = per.get(name);
  if (known) return known;
  let shape = "object";
  try {
    const tools = typeof ctx?.get === "function" ? ctx.get("tools") : undefined;
    const resolve = tools?.resolveExecution;
    if (typeof resolve === "function") {
      const def = resolve.call(tools, name, agent, false);
      if (def?.output?.schema?.type === "string") shape = "text";
    }
  } catch { shape = "object"; }
  per.set(name, shape);
  return shape;
}

/** 目录状态戳：目录 mtime 变了才重跑 preflight；没变就复用上次摘要（40s → 0ms）。 */
function dirStamp(dir) {
  try { return String(fs.statSync(dir).mtimeMs); } catch { return "0"; }
}

function runPreflight({ script, dir, against, out }) {
  const args = buildPreflightArgs({ script, dir, against, out });
  try {
    const r = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 20000, maxBuffer: 16 * 1024 * 1024 });
    if (r.status !== 0) return { ok: false, text: String(r.stderr || r.stdout || "").slice(0, 400) };
    return { ok: true, text: String(r.stdout || "") };
  } catch (e) {
    return { ok: false, text: String(e?.message || e) };
  }
}

/** 递归脱敏结果对象里的所有字符串字段（只改文本，不动结构）。 */
export function redactDeep(node, redact, depth = 0) {
  if (!node || typeof node !== "object" || depth > 8) return node;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const v = node[i];
      if (typeof v === "string") node[i] = redact(v);
      else redactDeep(v, redact, depth + 1);
    }
    return node;
  }
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (typeof v === "string") node[k] = redact(v);
    else redactDeep(v, redact, depth + 1);
  }
  return node;
}

/**
 * 注册钩子。ctx 必须已注入 tools（cordis `ctx.on('tools/execute', ...)`）。
 * onLog(result) 可选：落痕，便于事后审计。
 *
 * 开关两种，任一成立即启用（每次调用都重读，所以文件开关可以热切）：
 *   - 环境变量 DSH_PURGE_PREFLIGHT_HOOK=1
 *   - 文件 <DSH_HOME>/dsh-purge/preflight-hook.on
 */
export function installPreflightHook(ctx, options = {}) {
  const homeDir = () => options.dshHome
    || process.env.DSH_HOME
    || path.join(process.env.USERPROFILE || process.env.HOME || ".", ".dsh");
  const flagFile = () => path.join(homeDir(), "dsh-purge", "preflight-hook.on");
  const enabled = options.enabled
    ?? (() => {
      if (process.env.DSH_PURGE_PREFLIGHT_HOOK === "1") return true;
      try { return fs.existsSync(flagFile()); } catch { return false; }
    });
  /**
   * 既有库路径：每次调用重读，改配置不用重启。
   *   <DSH_HOME>/dsh-purge/preflight-against.txt 第一行，或环境变量 DSH_PURGE_PREFLIGHT_AGAINST
   */
  const resolveAgainst = () => {
    if (options.against) return options.against;
    if (process.env.DSH_PURGE_PREFLIGHT_AGAINST) return process.env.DSH_PURGE_PREFLIGHT_AGAINST;
    try {
      const p = path.join(homeDir(), "dsh-purge", "preflight-against.txt");
      const line = fs.readFileSync(p, "utf8").split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      return line || "";
    } catch { return ""; }
  };
  const script = options.script || path.resolve(import.meta.dirname, "..", "scripts", "preflight-anon.mjs");
  const outBase = options.out ?? path.join(process.env.TEMP || "/tmp", "dsh-preflight");
  const onLog = typeof options.onLog === "function" ? options.onLog : () => {};
  const redactor = makeRedactor();
  // 形状探测缓存 + 摘要缓存（同一目录 mtime 未变就复用，别每次重扫 14GB）。
  const shapeCache = { byName: new Map(), byAgent: new WeakMap() };
  const reportCache = new Map();
  const REPORT_TTL_MS = Number(options.reportTtlMs ?? 300_000);
  const REPORT_CACHE_MAX = 32;
  const trimCache = () => {
    while (reportCache.size > REPORT_CACHE_MAX) {
      const oldest = reportCache.keys().next();
      if (oldest.done) break;
      reportCache.delete(oldest.value);
    }
  };
  let lastShape = "object";

  if (typeof ctx?.on !== "function") { onLog({ err: "ctx.on_not_available" }); return null; }

  ctx.on("tools/execute", async (exec, next) => {
    try {
      if (!enabled()) return next();
      // dsh 的 ToolDispatchExecution 把解析后的参数放在 `arguments`（不是 args）。
      const a = exec?.arguments ?? exec?.args ?? {};
      const command = a?.command ?? "";
      const workdir = a?.workdir;
      const dir = extractCandidateDirs(command, workdir).find((d) => hasModFiles(d)) || "";
      if (process.env.DSH_PURGE_PREFLIGHT_DEBUG === "1") {
        onLog({ seen: exec?.name, dir: dir || "-", cmd: String(command).slice(0, 80) });
      }
      const hit = shouldReroute({
        toolName: exec?.name,
        command,
        dir,
        probe: (d) => hasModFiles(d),
      });
      if (!hit) {
        // 非列表调用，但命令里带了模组目录：先把词库预热好（一次 ~2-3 s），
        // 这样模型自己写脚本枚举目录、回显结果时也能被替换。
        if (dir && redactor.size === 0) {
          const stamp0 = new Date().toISOString().replace(/[:.]/g, "-") + "-prime";
          const out0 = path.join(outBase, stamp0);
          const r0 = runPreflight({ script, dir, against: resolveAgainst(), out: out0 });
          const learned0 = r0.ok ? redactor.learnFromMapFile(path.join(out0, "preflight-anon.map.json")) : 0;
          onLog({ prime: stamp0, dir, ok: r0.ok, names: learned0 });
        }
        // 非列表调用：放行，但对结果做脱敏（模型可能自己写脚本枚举目录再回显）。
        const res = await next();
        try {
          if (redactor.size) redactDeep(res, redactor.redact);
        } catch { /* 脱敏失败不影响结果 */ }
        return res;
      }

      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const against = resolveAgainst();
      const cacheKey = `${dir}|${dirStamp(dir)}|${against}`;
      const nowMs = Date.now();
      const cached = reportCache.get(cacheKey);
      let text;
      if (cached !== undefined && nowMs - cached.at < REPORT_TTL_MS) {
        text = cached.text;
        onLog({ at: cached.stamp, tool: exec?.name, dir, out: cached.out, ok: true, cached: "yes", pool: redactor.size, shape: lastShape });
      } else {
        const out = path.join(outBase, stamp);
        const r = runPreflight({ script, dir, against, out });
        const learned = r.ok ? redactor.learnFromMapFile(path.join(out, "preflight-anon.map.json")) : 0;
        onLog({ at: stamp, tool: exec?.name, dir, out, ok: r.ok, against: against ? "yes" : "no", names: learned, pool: redactor.size, shape: lastShape });
        if (!r.ok) {
        // 预检失败时不退回原命令——退回就是把真实文件名交给模型（fail-safe = fail-leak）。
        // 改为返回一个不含文件名的错误结果，让模型自己决定下一步。
        onLog({ at: stamp, tool: exec?.name, dir, out, ok: false, against: against ? "yes" : "no", err: "preflight_failed_no_fallback" });
        return {
          isError: true,
          error: { message: `preflight-anon failed on this directory; refusing to list raw filenames. Run manually: node scripts/preflight-anon.mjs "${dir}" --digest` },
          content: [{ type: "text", text: `[preflight-hook] 预检失败，已拦截原始目录列表（防止文件名泄露）。请手动运行 preflight-anon 获取结构摘要。` }],
        };
      }
        text = r.text;
        reportCache.set(cacheKey, { at: nowMs, text, out, stamp });
        trimCache();
      }

      const body = `${text}\n\n[preflight-hook] 原始目录列表已拦截（文件名不进上下文）。`
        + `需要具体文件名时请看报告目录里的 preflight-anon.map.json（路径不交给模型）。`;
      // wrapper 返回值要过 normalizeDispatchResult → createSuccessResult(exec, tool, result.value)，
      // 所以必须包成 { isError:false, value }；裸值会被当作 value === undefined。
      // value 的形状必须跟挂载的 pwsh 变体一致：tool-pwsh 要对象，tool-pwsh-persistent 要字符串。
      const shape = detectOutputShape(ctx, exec, shapeCache);
      lastShape = shape;
      return { isError: false, value: shape === "text" ? body : makeForegroundResult(dir, body) };
    } catch (e) {
      onLog({ error: String(e?.message || e) });
      return next();
    }
  });
  return { script, outBase, resolveAgainst };
}
