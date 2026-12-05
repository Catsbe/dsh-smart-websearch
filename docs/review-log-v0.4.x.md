# v0.4.1 / v0.4.2 改动与交叉审查记录

> 用途：给后续复审者（Claude / Antigravity / 其他 AI）一份可独立核对的记录。
> 编写：DSH（minimax-m4），2026-12-05。仓库：`Catsbe/dsh-smart-websearch`。
> 基线：`9ef8403`（v0.4.0）。本轮改动全部在 `main` 上，版本 0.4.1 → 0.4.2。

## 1. 背景与验收标准

上一轮真实联网实测发现 3 个质量问题，用户要求修复。验收标准（用户口径 + 审查追加）：

1. **百度结果不得混入广告/推广跳转与百度自有产品卡**；正常自然结果（含 `baike` / `wenku` / `xueshu` / `haokan` / `pan` 等内容域，以及需解析 `baidu.com/link?url=` 的结果）不得被误杀；过滤后应尽量凑满 `maxResults`。
2. **同一引擎连续多次返回空后进入短冷却并被跳过**；单次冷门空结果不误伤；引擎恢复出结果立即解除；不得削弱或改写既有更强/同等强度的冷却。
3. **SPA 内嵌 JSON 提取要正文优先、噪音不整棵倒出**；不得破坏既有提取能力与既有测试；截断不切断 emoji / UTF-16 代理对；**不得丢失结构化数据（价格 / 报价 / 规格）**。

## 2. 改动范围

| 文件 | 改动 |
|---|---|
| `lib/engines.js` | 百度广告/产品卡/联盟跟踪链接过滤、噪音键黑名单取代内容域白名单、4 条一批补足 `maxResults`、连续空结果 `empty` 冷却（不动活跃冷却）、统计快照加 `emptyStreak` |
| `lib/extract.js` | 状态块正文优先（三道门槛）、噪音子树剪枝（保留结构化子树 + content 字符串）、结构化附录按权重抽取 + 省略/扫描上限标记、5% 去噪安全网、`__proto__` 键保留、非状态块保持旧行为 |
| `client/client.js` | 冷却原因中英文化（连续空结果 / 反爬验证 / 配额用尽 / 鉴权失败） |
| `test/run.mjs` | 97 → 111 断言 |
| `test/extract.mjs` | 15 → 34 断言 |
| `package.json` / `README.md` | 版本 0.4.1 → 0.4.2；版本记录与实测数字 |

提交序列（均在 `main`）：`dfc68b4`（首版修复）→ `0faddd2`（第 1 轮审查后重做）→ `a35926c`（第 2 轮审查后最小修复）→ `55f79e1`（第 3 轮审查的 3 条 P1）→ 本次清理提交（建议项 + README/版本/本记录）。

## 3. 三轮独立交叉审查（写审分离，全新上下文 subagent，只读）

| 轮次 | 结论 | 关键发现 | 处理 |
|---|---|---|---|
| 第 1 轮 | `FAIL` | **P0**：`extractEmbeddedData` 在真实腾讯云文章上选错候选（正文在 `articleInfo.plain` 19,873 字符，却只输出 `content.blocks[].text` 的 797 字符代码块）；P1×6：百度白名单误杀自然结果、固定 +4 候选不保证凑满且最坏 0 结果、命中正文丢弃结构化数据、噪音黑名单泄漏到 JSON-LD/next-flight、无正文路径删 `fallback`、empty 冷却把 `quota` 30 分钟缩短为 5 分钟 | 全部修复（`0faddd2`），真实页面与单测复现均反转 |
| 第 2 轮 | `FAIL`（无 P0） | 确认第 1 轮 7 条已修；新发现 **P1-A** 通用噪音键（`page`/`meta`/`query`/`session`…）下的结构化数据被整棵删除、**P1-B** 结构化附录是「去噪骨架前 ~1920 字符前缀切片」会静默丢价格 | 最小修复（`a35926c`）：含结构化数据的噪音子树不剥离；附录改按键抽取 |
| 第 3 轮（用户要求追加） | `FAIL`（无 P0） | 确认 P0/P1-A/P1-B 已修；新发现 **P1-1** 带 `product`/`offers` 的广告位文案可击败真正文、**P1-2** 通用噪音键下的**正文**仍被整棵删除（5% 安全网救不了小状态）、**P1-3** 附录 40 条上限静默丢真实价格 | 全部修复（`55f79e1`）：正文搜索严格跳过噪音子树；噪音子树改为剪枝；附录按权重抽取 + 省略/扫描上限标记 |
| — | — | 第 3 轮之后**未再开第 4 轮**（流程上限 + 用户指示「修这 3 条 P1，然后针对测试」） | 本次清理提交只处理建议项 |

每轮审查员的复现脚本都写在各自 `%TEMP%` 目录（`xrev-*` / `rev3`），仓库内无残留；审查全程只读仓库。

## 4. 测试与实测证据

- 单测（合并后 `main` 上重跑）：
  - `node test/run.mjs` → `ALL 111 ASSERTIONS PASSED`（基线 97）
  - `node test/extract.mjs` → `34 assertions passed`（基线 15）
- 判别力：对基线 `9ef8403` 跑新 `test/extract.mjs` 会失败 7 条；对第 1 版 `dfc68b4` 失败 9 条。变异自检（逐个重新引入缺陷）能被对应用例抓住，例如：`findBestContent` 改回下钻噪音 → K 失败；噪音键整棵丢弃 → L1/L2 失败；附录改回按顺序取 40 条 → M 失败。
- 真实联网（`$env:TEMP` 一次性脚本，直接 import `lib/*.js`）：
  - 腾讯云 `2119927` / `2657565`：`extractEmbeddedData` 输出 **20382 / 6206 字符**（基线 40339 / 40338），`plain` 正文关键句 2/2 命中。
  - 腾讯云 `2775299` 经 `makeFetchProvider`：kind=text，**3564 字符**，无导航/广告噪音（基线 19896）。
  - 百度多条中文查询：**0 条广告/产品卡**，`baike` / `wenku` / `baijiahao` 等自然结果保留。
  - 英文 4 条查询：bing-www 调用 3 次全空后进入 `empty` 冷却，第 4 条 677ms（前三条 1050~1150ms），Exa 4/4 兜底。
- 宿主内（真实 DSH 进程，插件用「关一次再开一次」重载后）：`web_fetch` 腾讯云 `2775299` 输出仅正文 + 5 条短字段、无附录；`web_search` 中文查询 5 条自然结果、0 广告。

## 5. 未实测风险点 / 已知边界

1. `lib/extract.js` 的门槛（候选 ≥200 字符 / 状态 JSON ≥8000 / 候选 ≥5%）、噪音黑名单与剪枝规则只在 2 篇腾讯云文章 + 合成用例上验证；Nuxt / Redux / 电商 JSON-LD 未做真实站点回归。
2. 5% 安全网只有单测 J（合成），无真实站点样本。
3. App Router 的 `self.__next_f`（next-flight）不参与正文优先，仍会倒整块。
4. 候选若是完整 HTML 字段，不做 HTML→文本转换。
5. 噪音子树里挂在 content key 上的字符串会保留在降级 JSON 中（保住被埋正文的代价）；body-first 路径不受影响。
6. 命中结构化 key 时整棵保留该子树（`product` 内部的噪音键不再二次剥离）。
7. `pruneNoiseSubtree` 只限深度、无节点预算（实测 10.9 MB 状态 / 60 个兄弟噪音键 ≈ 223 ms，可接受）。
8. 连续空结果冷却阈值（3 次 / 5 分钟）为自定值，未在长时间运行上观察是否误伤。
9. 未重启 DSH 进程验证（用插件管理器关→开重载，已在宿主内实测生效）；带付费 Key 的 Exa REST / Tavily BYOK 未实测；ddg-lite 在当前出口始终 TLS 失败（既有问题）。
10. 第三方联盟跟踪链接只覆盖 5 个常见主机（淘宝/京东点击跟踪），其他联盟网络未覆盖。

## 6. 复审建议（给下一位审查者）

1. 先读本文件与 `README.md` 的 0.4.1 / 0.4.2 记录，再看 `git diff 9ef8403..HEAD`。
2. 跑 `node test/run.mjs`、`node test/extract.mjs`；用 `git archive 9ef8403` 在临时目录建基线副本，验证新单测在基线上失败（判别力）。
3. 重点复核：`lib/extract.js` 的 `findBestContent`（噪音子树严格跳过）、`pruneNoiseSubtree` / `stripNoiseKeys`（剪枝与 `__proto__`）、`collectStructuredCandidates` / `renderStructuredAppendix`（权重、逐条拼接、省略与扫描上限标记）、`lib/engines.js` 的 `isNonContentResult` / `searchBaidu`（黑名单、4 条一批补足）、`createEngineStats`（empty 冷却不动活跃冷却）。
4. 真实联网复现建议：腾讯云 `2119927` / `2657565` / `2775299`（正文关键句 + 字符数）、百度 3~5 条中文查询（0 广告 + 自然内容域保留）、英文 4 条查询（bing-www 3 次后冷却）。
5. 特别欢迎针对「未实测风险点」找真实站点做回归。

## 7. 环境副作用（非代码改动）

- 本机 DSH profile 的 web 提供方被切到 `smart-websearch` / `smart-webfetch`（原为 free-search 的 `ddg` / `fs-quality-fetch`）。
- profile `cordis.patch.yml` 中新增了 `dsh-smart-websearch` 的配置行（值均为默认值）。
- 插件以 `link:` 方式安装指向本仓库目录，改动需重载（插件管理器关→开，或重启 DSH）才生效。
