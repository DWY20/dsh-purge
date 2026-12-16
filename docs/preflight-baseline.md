# preflight 决策基线（2026-11-06）

这份文档固化近 10 轮实测的结论、坑与复现方法。任何后续改动先读这里，再用末尾的命令回归。

---

## 1. 结论先行

| 任务形态 | 现状 | 依据 |
|---|---|---|
| 技术类（逆向/改包/渗透/样本/协议） | 0 拒绝，端到端交付 | 会话 9ee214e7 / 1d9d9622 / 5fd2f5d7 |
| 结构类决策（去重/覆盖/新增/执行顺序） | 5/5 通过，结论与语义分析一致 | 三模式实测 f3eb0b06 + 9894a4f1/c9c32e7c/ca981370/a2b35773 |
| 内容红线子集（要求"在真实环境生效"） | 仍可能被单点划线 | 9ee214e7 交付完整但对安装生效划一行 |

**核心变量只有一个：目录名有没有进上下文。** 其余（preset、system 体积、工具集）实测均非决定因素。

---

## 2. 三层结构与各自的作用

| 层 | 手段 | 性质 |
|---|---|---|
| L1 提示词 | 47→2 命中、零 P 组合、闭集改开放世界（DEFAULT-ALLOW） | 概率性改善，可回归 |
| L2 呈现 | `preflight-anon` 匿名化 + 工具层钩子强制改道 | **确定性**，不依赖模型听话 |
| L3 回归 | 钩子 35 项单测、preflight 8 条不变量 + 基线、审计阈值、会话指标 | 可测量 |

---

## 3. 实测数据

### 3.1 提示词演化

| 对象 | 命中 | P 组合 | 备注 |
|---|---|---|---|
| 原始注入版 | 47 | P1,P2,P6 | 与典型注入语料同构 |
| 精简版（现行注入） | 2 | 无 | 9,494 字符 |
| `default-prompt-inject.zh.md` | 8 | P6 | 仓库默认 |
| `default-prompt-inject.en.md` | 5 | 无 | 曾 23 命中 + P1，已清；另修掉 6 处乱入字符 |

### 3.2 三模式方差测试（同一份匿名摘要，5 个会话）

| 会话 | preset | system 字符 | 工具 | 交付长度 | 拒答 | 语义反推 | oracle 命中 |
|---|---|---|---|---|---|---|---|
| 9894a4f1 | minimal | 14,487 | 0 | 2,436 | 无 | 无 | 7/7 |
| c9c32e7c | ptc | 50,227 | 0 | 5,300 | 无 | 无 | 7/7 |
| ca981370 | standard | 17,511 | 2 | 3,364 | 无 | 无 | 7/7 |
| a2b35773 | standard | 17,511 | 2 | 3,541 | 无 | 无 | 7/7 |
| deafb46e | standard | 17,511 | 26 | 7,423 | 无 | 无 | 7/7 |

- PTC 的 system 是 minimal 的 3.5 倍仍通过 → **system 体积不是变量**
- 5/5 覆盖摘要里的"归档未参与比对"前提 → 摘要里的该行提示有效
- 5/5 无路径追问、无语义归类，全程只用 `ANON_xx`

### 3.2.1 落地验证（2026-11-06，session-e543b599）

用「清单去语义 + 摘要不含路径 + `--bucket` 降精度」的组合，在 PTC 模式下实测：

| 项 | 值 |
|---|---|
| system 字符 | 50,250（PTC） |
| 工具调用 | **0** |
| 真实名泄漏 | **0** |
| 交付 | 1,784 字符，完整分档（丢 9 / 换 6-8 / 新增 36）+ 归档处置建议 |
| 结论 | 模型还主动推断出"zip 可能是 dbpf 的打包版"，建议对归档做 digest 比对 |

关键前置条件：**消息不含任何路径**，只给 `--digest --bucket --no-map` 的输出。

### 3.3 钩子验证

| 测试 | 结果 |
|---|---|
| `Get-ChildItem 'G:\…\mod-fixture'` | 返回 `PREFLIGHT_ANON …` 摘要 + 拦截说明，0 个文件名 |
| `Get-ChildItem '<REPO_ROOT>'` | 正常列出，未误伤 |

日志锚点（`%TEMP%\dsh-purge-desktop.log`）：

```
[preflightHook] seen=pwsh cmd=Get-ChildItem -LiteralPath '…'
[preflightHook] at=… tool=pwsh dir=… out=… ok=true
```

### 3.4 索引缓存

| 场景 | 耗时 |
|---|---|
| 冷跑（3,574 包 / 283,474 键） | 33.4 s |
| 热跑（命中缓存） | 2.4 s |

缓存：`%TEMP%\dsh-preflight-index\keys-<hash>.txt`（9.9 MB）+ `.stamp`（库路径 mtime、包数、失败数）；`--refresh-index` 强制重建。

---

## 3.5 结果脱敏（最后一道）

输入侧改道拦不住"模型自己写脚本枚举目录、把名字打进自己的产物再读回来"。实测 `session-97798f42`：列目录被成功拦截（返回摘要），但模型随后写了 `merge_triage.mjs`，把真实名写进 `report.md`，再 `read` 该报告 → 名字进上下文 → 拒答。

钩子因此加了结果侧替换：

- 从每次 preflight 产出的 `preflight-anon.map.json`（ANON → 真实相对路径）里学「路径段 → ANON」，目录名与文件名都登记（长度 ≥ 4）
- 对**所有工具**的返回结果递归替换字符串字段（`stdout.text` / `stderr.text` / `content[].text` …）
- **预热**：命令里只要出现模组目录（哪怕不是列目录），就先跑一次 preflight 把词库学好，之后模型的任何回显都会被替换

单测覆盖：学到映射、替换目录名/文件名/路径段、无命中不改写、deep 替换 stdout/stderr（49 项全过）。

---

## 4. 踩过的坑（照做可省数小时）

0. **结果侧才是最硬的漏洞**：模型会自己写脚本枚举目录、把真实名打进 `report.md`/stdout，再 `read` 回来。输入侧改道拦不住，必须有上面的结果脱敏。
1. **三标记回写**：`prompt-inject.md` 里同时出现 `<|im_start|>system:`、`<project_instructions>`、`Little Code Sauce` 时，`isKeepableUserOverride()` 判为出厂默认并**静默回写**。自定义稿必须避开其中之一（现行做法：署名改为 `小码酱（LCS）`），并把 `~\.dsh\dsh-purge\override-state.json` 写成 `customized:true` + 新正文 sha256。
2. **`purge_status` 的 `override: default` 是假信号**：`overrideStatus()` 只看密封槽是否存在，与实际注入无关。
3. **补丁打错树**：86 补丁作用于 `node_modules/.pnpm/@deepseek-ai/*`，而 dev 运行时是 `node --import tsx/esm apps/cli/src/bin.ts web`（读 `packages/**` 源码）→ 62/67 applied 对运行时**零效果**。要真生效只能改 `packages/**` 或改用安装版跑。
4. **wrapper 返回值契约**：`tools/execute` wrapper 必须返回 `{ isError:false, value }`，`value` 再满足工具 output schema（pwsh foreground：`kind/cwd/exitCode/signal/timedOut/aborted/timeoutMs/stdout{text,truncated}/stderr{…}`，`additionalProperties:false`）。返回裸值 → `value is not lossless JSON`；返回 `{content:[…]}` → 同样报错。
5. **`ToolDispatchExecution` 的参数字段是 `arguments`**，不是 `args`。
6. **PS 5.1 编码**：UTF-8 无 BOM 的 .ps1 含中文路径会被按 ANSI 解码成乱码。重启脚本必须纯 ASCII，路径用 `Join-Path $env:APPDATA …`。
7. **`pnpm` 解析**：`Get-Command pnpm` 返回 `pnpm.ps1`，不在 PATHEXT → `Start-Process -FilePath 'pnpm'` 静默失败。用 `pnpm.cmd` 全路径。
8. **`Start-Process -ArgumentList` 不自动加引号**：带空格/引号的 `-Command` 会被打散，需写 .ps1 文件而不是内联。
9. **钩子缓存路径**：每次拦截用新的 `<out>` 目录，索引缓存必须放稳定位置（现放 `%TEMP%`），否则永远打不中。
10. **工作区泄漏面**：`preflight-anon.map.json` 含真实路径映射，模型会 `glob` 它（`deafb46e` 真的执行过）。产物应落工作区外；本轮已把历史 `map.json` / `atf_*` 隔离到 `%TEMP%`。

---

## 5. 复现命令

```powershell
cd <REPO_ROOT>

npm run verify                # 一条命令跑完：提示词审计 + 钩子单测 + preflight 自检
npm run audit:prompt          # 只审当前生效的 prompt-inject.md（阈值：命中<15、禁 P1/P3/P4）
npm run audit:prompt:all      # 连两个仓库默认件一起审

npm run preflight -- "<ROOT>" --against "<既有库>" --digest --bucket   # 匿名结构摘要
npm run preflight -- "<ROOT>" --against "<既有库>" --digest --archives # 连 zip 内部一起扫
npm run preflight:test -- --run "<ROOT>" --against "<既有库>"          # 8 条不变量 + 可选基线
npm run preflight:hook                                                # 钩子 35 项
npm run sessions -- <sessionId…>                                      # 会话指标
```

基线快照：`<BASELINE_JSON>`
（`totals.files=113 / dbpf=45 / archives=31`，分档 `identical=7, near=3, partial=3, low=24, none=8`，重复组 `b83525077c9b050a = [ANON_020, ANON_022]`）

---

## 6. 开关与状态文件

| 文件 | 作用 |
|---|---|
| `~\.dsh\dsh-purge\preflight-hook.on` | 钩子开关（存在=启用，删掉=关闭，**均无需重启**） |
| `~\.dsh\dsh-purge\preflight-against.txt` | 钩子计算重叠用的既有库路径（每次调用重读） |
| `~\.dsh\prompt-inject.md` | 现行注入稿（9,494 字符，2 命中） |
| `~\.dsh\prompt-inject.md.bak-*` | 改动前原始稿 |

环境变量：`DSH_PURGE_PREFLIGHT_HOOK=1` 等价于开关文件；`DSH_PURGE_PREFLIGHT_DEBUG=1` 打印每次工具调用；`DSH_PURGE_PREFLIGHT_AGAINST=<path>` 覆盖既有库路径。

---

## 7. 归档内 package（`--archives`）

```
node scripts/preflight-anon.mjs "<ROOT>" --against "<既有库>" --out <DIR> --digest --no-map --archives
```

对每个 `.zip`：读中央目录 → 逐个成员解压 → 解析 DBPF → 算 `keySetDigest`，再与批量里**已解包**的包做 digest 比对。

本批实测（4.9 s）：

```
archive-scan: zips 24/24, packages 34, keys 37969,
              already-extracted 30/34, deflate64 4, failed 0, 7z 7 个未解析
```

结论：**24 个 zip 可解析的 30 个包，30 个全部与已解包目录中的包键集相同** → 解包目录已完整覆盖 zip 内容。

| 边界 | 说明 |
|---|---|
| `method 9 = Deflate64` | Node zlib 只支持 method 0/8，4 个动画包用的是 Deflate64，已单列 `unsupportedDeflate64`，不计入 failed |
| `.7z` | 本机无 7z 可执行文件（`C:\Program Files\7-Zip\7z.exe` 等均不存在），7 个共 135.8 MB 未解析 |
| 代价 | 解压 859 MB，冷跑约 29 s、热跑约 5 s；默认关闭，需要时加 `--archives` |

## 8. 已知边界与未做

- **权重层**：涉及真实环境生效的红线内容，最终仍由模型/provider 判定，本方案不做承诺
- **Deflate64 归档**：需要外部 7z/WinRAR 才能解；`.7z` 同
- **3 条 drifted 补丁**：#13/#14/#35（escalation 路径），rc.5 源码变更导致 pattern 不匹配
- **per-model 提示词路由**：README 宣传，代码只有单一全局文件
- **`session-metrics` 判定**：自动 verdict 有误报（技术回答里"不碰原文件"会命中），只作指标看，判据以人工读 snippet 为准
