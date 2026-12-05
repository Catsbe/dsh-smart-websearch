# dsh-smart-websearch

> 让 [DeepSeek Harness](https://www.deepseek.com/harness/) 的联网搜索 **短小精悍、更快更稳、零冗余**：智能分流 · 5 引擎 Hedge 兜底 · HTTP/SOCKS5 代理探测 · Markdown 协商 · SSRF 防护。

一个即插即用的 **web 搜索 / 网页抓取后端插件**。它**不新增任何工具 schema**（不膨胀上下文），只接管 DSH 自带的 `web_search` / `web_fetch`，把它变成最适合真实网络环境（尤其是中国大陆与代理/TUN 环境）的轻量引擎。

---

## 为什么选它

1. **短小精悍、零额外工具**：不向模型塞入十几个复杂工具，省下宝贵上下文窗口。
2. **协议级代理自动探测（支持 HTTP & SOCKS5）**：自动识别环境变量、Windows 系统代理和本机活跃代理端口（如 Clash `7890`/`7897`、v2rayN `10808` SOCKS5 / `10809` HTTP），**过滤掉普通 8080 Web 服务**，未检测到代理时直接走直连/TUN 模式，不白撞死端口。
3. **5 引擎 Hedge 对冲 + 冷却熔断**：结合 **Bing + 百度（`mu` 直出免跳转）+ 免 Key Exa MCP + 免 Key Tavily + DuckDuckGo-Lite**；HTML 引擎遇反爬/验证码自动短冷却，立即切给结构化免 Key 引擎。
4. **前沿省 Token 抓取链路**：请求头主动协商 `Accept: text/markdown`（支持 Cloudflare/现代文档站直出 Markdown）；普通大页面自动剥离 `<script>/<style>/<nav>/<footer>` 并精确平衡提取 `<main>/<article>`；JS 空壳页自动提取内嵌 JSON（Next.js flight / `__NEXT_DATA__` / JSON-LD / Nuxt / Redux）。
5. **安全与生命周期闭环**：`web_fetch` 内置原生 DNS/重定向 SSRF 防护（默认放行 Clash TUN Fake-IP `198.18.0.0/15`）、UTF-16 孤立代理对保护、密钥脱敏；采用**运行时安全接管**，禁用插件不会留下悬空配置把搜索搞挂，并内置一键恢复官方默认按钮。

---

## 工作原理

插件向 `ctx.web` 注册两个提供方，**复用自带工具、零新增工具 schema**：

- `smart-websearch`：搜索提供方。按查询语言与时间范围智能编排引擎链——
  - 中文：`cn.bing 直连 → 百度直连 → Exa → Tavily → www.bing → DDG`
  - 英文：`www.bing → Exa → Tavily → DDG → cn.bing → 百度`
  - 全链路兼容直连 / Clash TUN / HTTP / SOCKS5 代理；支持 `timeRange` 时间过滤、域名黑名单让位过滤与并发 `inflight` 去重。
- `smart-webfetch`：抓取提供方。按域名国内直连/海外代理智能选路并互兜，支持 `gzip/deflate/br`（含 raw deflate）、断连保护、`charset` 识别、`text/markdown` 内容协商、3 分钟短期缓存、`lib/extract.js` 正文去噪与 SPA 内嵌 JSON 提取，全跳受 SSRF 校验保护。

---

## 安装

需要 [`dsh` CLI](https://www.npmjs.com/package/@deepseek-ai/dsh)（Node ≥ 22.19，**零 npm 第三方依赖**）：

```sh
dsh plugin --profile desktop add "link:<path-to-dsh-smart-websearch>"
```

装好即生效——启动时会自动检测并安全接管处于出厂默认的 `web.searchProvider` / `web.fetchProvider`（不会强抢其它已显式配置的第三方提供方）。在 **设置 → 智能联网搜索** 中也可查看当前探测到的协议与端口、一键测试国内外通道、或一键恢复官方默认提供方。

---

## 主要配置项

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `engines` | `["bing", "baidu", "exa", "tavily", "ddg-lite"]` | 启用的搜索引擎 |
| `proxyUrl` | `""` | 留空=协议级自动探测；支持 `http://`、`socks5://` 或端口；`direct`=强制直连 |
| `defaultProxyPort` | `7890` | 自动探测时优先探测的端口（仅在确实监听代理时选用） |
| `autoTakeover` | `true` | 启动时自动安全接管出厂默认的 DSH web 提供方 |
| `exaApiKey` / `tavilyApiKey` | `""` | 可选升级 Key；留空自动走免费匿名 MCP / keyless 通道 |
| `blockedDomains` | `[]` | 域名黑名单（剔除并自动由后续结果补位） |
| `allowFakeIpCidrs` | `["198.18.0.0/15"]` | SSRF 防护下允许的透明代理 Fake-IP 网段 |
| `perEngineTimeoutMs` / `searchBudgetMs` / `hedgeMs` | `10000` / `16000` / `3000` | 单引擎超时、总预算、Hedge 并行延迟 |
| `fetchTimeoutMs` / `fetchCacheTtlMs` | `20000` / `180000` | 网页抓取超时与短期内存缓存（3 分钟） |
| `spaExtraction` / `boilerplatePruning` | `true` / `true` | SPA 内嵌 JSON 提取与 HTML 正文去噪 |
| `searchHygiene` / `hygieneGuidance` | `true` / `true` | 中英文 bigram 重复搜索提醒与精简系统引导 |

---

## 开发与测试

```sh
node test/run.mjs        # 离线全量单测（含 HTTP/SOCKS5/SSRF/Hedge/Exa/Tavily/探测等）
node test/extract.mjs    # 正文去噪与 SPA 数据提取单测
node test/routing.mjs    # 真实联网分流验证
```

---

## 版本记录

- **0.4.2**（第 3 轮独立审查后的修复）：
  - **广告位不再能冒充正文**：`findBestContent` 严格跳过噪音子树——带 `product` / `offers` 的广告位文案不会再被当成文章正文。
  - **噪音子树改为剪枝而非整棵删除**：`stripNoiseKeys` 对 `page` / `meta` / `query` / `session` 等噪音键只保留「结构化子树 + content key 字符串」，藏在这些通用键下的**正文与价格**不再丢失（5% 安全网保留）。
  - **结构化附录按权重抽取**：`price` / `offers` / `specs` / `sku` / `stock` 优先于 `product` / `plan`，再优先于 `rating` / `review`；逐条拼接不切断条目（始终是合法 JSON），被丢弃时输出 `…[N structured entries omitted]`，扫描触顶时输出 `…[structured scan limit reached]`。
  - **冷却不再动活跃冷却**：有正在生效的冷却（`bot-wall` / `quota` / `auth` / `empty`）时，连续空结果既不改写原因也不延长；仅在引擎空闲时才给 5 分钟 `empty` 冷却。
  - **第三方联盟点击跟踪链接被丢弃**：`s.click.taobao.com` / `click.taobao.com` / `c.click.taobao.com` / `s.click.jd.com` / `union-click.jd.com` 不再作为来源页（普通淘宝/京东商品页保留）。
  - **`__proto__` 字面量键不再被吞**：去噪与剪枝重建对象时使用无原型对象。
  - 测试：`test/run.mjs` 111 断言、`test/extract.mjs` 34 断言（新增 K/L1/L2/M/N/O 与联盟链接、冷却不延长用例）。
  - 复核记录见 [`docs/review-log-v0.4.x.md`](docs/review-log-v0.4.x.md)。
- **0.4.1**（质量修复，实测对比见下）：
  - **百度广告 / 产品卡过滤**：`lib/engines.js` 丢弃带 `ec-tuiguang` / `data-tuiguang` 推广标记的结果容器、链接为 `baidu.php` 广告跳转或带 `fr=aladdin` / `aigcsid` / `us=newvui` / `bd_vid` 等推广参数的结果；跳转解析后仍指向百度自有**产品卡**域（`www.baidu.com` SERP、`chat.baidu.com` AI 卡、`nourl.ubs.baidu.com`、`*.recommend_list.baidu.com`、`image` / `abg` / `easylearn`）的结果一并剔除。**只列黑名单、不用白名单**：`baike` / `zhidao` / `tieba` / `baijiahao` / `jingyan` / `wenku` / `xueshu` / `haokan` / `pan` 等真实内容域一律保留。过滤后按 4 条一批继续向下取候选补足 `maxResults`（凑满即停，不再固定 +4 截断）。真实联网：旧版每查询 8 条（其中 2 条查询各混入 1 条广告/产品卡），新版 5~7 条、0 条广告（条数变少是因为百度自有产品卡被剔除后自然结果已到顶；`baike` / `wenku` / `baijiahao` 等自然结果保留）。
  - **连续空结果短冷却**：同一引擎连续 3 次返回空（被相关性守卫拦下或本身无结果）后进入 5 分钟 `empty` 冷却，一旦成功立即清零；有活跃冷却时一律不改写、不延长。避免在当前出口持续返回垃圾结果的引擎（如经代理访问 `www.bing.com`）每条查询白等约 0.4s。真实联网 4 条英文查询：旧版 bing-www 调用 4 次全空，新版调用 3 次后进入冷却，第 4 条查询 1262ms → 707ms。
  - **SPA 内嵌 JSON 正文优先（带三道门槛）**：`lib/extract.js` 仅对 `__NEXT_DATA__` / Redux / Nuxt 等**状态块**先递归定位正文（`plain` / `content` / `article` / `body` / `markdown` / `text` 等 key 下最长有效字符串，块数组会拼接；data URI / base64 垃圾被排除，噪音子树一律不下钻），需同时满足「候选 ≥200 字符、状态 JSON ≥8000 字符、候选 ≥ 状态 JSON 的 5%」才启用；命中后输出正文 + 少量高信号短字段 + 结构化数据附录，不再倒整棵 JSON；未命中时输出**去噪 JSON**（去噪后不足原始 5% 则回退原始 JSON）。**非状态块（JSON-LD / script-json / next-flight）完全保持旧行为**，不做噪音剥离。实测：腾讯云开发者社区 `2775299` 经抓取提供方 19896 → 3564 字符（正文 + 5 条短字段，无导航/广告）；`2119927` / `2657565` 直接提取 40339 / 40338 → 20382 / 6206 字符，正文关键句均命中。
  - 已知边界：App Router 的 `self.__next_f`（next-flight）不参与正文优先；候选为完整 HTML 字段时不做 HTML→文本转换；门槛阈值仅在腾讯云文章与合成用例上验证；噪音子树里挂在 content key 上的字符串会保留在降级 JSON 中（保住被埋正文的代价）。
- **0.4.0**：
  - **新增架构模块 `lib/net.js`**：原生 RFC 1928 SOCKS5 代理支持（搜索与抓取统一传输）、HTTP 代理认证补全、重定向 `res.url` 修复、流式解压防挂死（含 raw deflate）、DNS/重定向 SSRF 防护（默认兼容 Clash TUN `198.18.0.0/15`）、UTF-16 孤立代理对安全截断、URL 追踪参数剥离与凭据脱敏。
  - **协议级代理探测**：`lib/proxy-detect.js` 通过真实 HTTP/SOCKS5 握手验证端口，过滤本地普通 Web 服务，不再强塞死端口 `7890`；完整支持并透传 `socks5://` 代理。
  - **引擎矩阵升级**：新增免 Key **Exa MCP** 与 **Tavily keyless**（可选配置 Key 升级）；百度优先提取 `mu` 真实 URL 免跳转；补全 Bing/百度/DDG 时间范围过滤；新增按错误分类（`bot-wall`/`quota`/`auth`）冷却熔断、域名黑名单、`inflight` 并发去重与运行态统计；修复 TUN/直连用户国际引擎被跳过的问题。
  - **抓取与省 Token 升级**：主动发送 `Accept: text/markdown` 协商直出 Markdown；新增 3 分钟抓取缓存；`lib/extract.js` 先剥离 `<script>/<style>/data:` 并用平衡标签栈提取 `<main>/<article>` 修复嵌套截断、对 SPA 数据块做信噪比权重排序；`lib/index.js` 搜索卫生改用中文 bigram 修复中文判重失效。
  - **生命周期与 UI 升级**：移除 `cordis.patch.yml` 静态 `web` 覆盖改为运行时安全接管，设置页新增引擎开关、高级选项折叠区、国内外通道一键实测与「恢复官方默认提供方」按钮。
- **0.3.0**：代理自动探测、图形化设置界面、超时/换路优化、编码与正文去噪。
- **0.2.1 / 0.2.0**：通用 SPA 内嵌数据提取与状态码门槛。
- **0.1.1 / 0.1.0**：零 npm 依赖原生传输、语言分流、多引擎 Hedge、搜索卫生。

## 许可

[Apache-2.0](LICENSE)。
