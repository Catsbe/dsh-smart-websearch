/**
 * dsh-smart-websearch — smart web search + fetch provider for DeepSeek Harness (v0.4.0).
 *
 * Registers two ctx.web providers (zero extra tool schemas):
 *   - "smart-websearch": language-aware Bing + Baidu + keyless Exa/Tavily + DuckDuckGo-Lite,
 *                        hedged fallback, cooldown-guarded, cached.
 *   - "smart-webfetch":  SSRF-guarded HTTP(S) fetch, domestic-direct / overseas-proxy (HTTP & SOCKS5),
 *                        Markdown content negotiation, boilerplate pruning, SPA JSON recovery, short cache.
 *
 * @license Apache-2.0
 */
import z from "@deepseek-ai/schemastery";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { makeSearchProvider, makeFetchProvider } from "./engines.js";
import { maskProxyUrl, querySimilarity } from "./net.js";
import { createProxyResolver } from "./proxy-detect.js";
import {
  mountSmartWebsearchRoutes,
  planProviderRestore,
  planProviderTakeover,
  readProviderSelection,
} from "./routes.js";

export const name = "dsh-smart-websearch";
export const inject = ["web", "tools", "systemPrompt"];

const VALID_ENGINES = new Set(["bing", "baidu", "exa", "tavily", "ddg-lite"]);

const HYGIENE_GUIDANCE = [
  "Web-search hygiene (to avoid wasted searches and tokens):",
  "- Before calling web_search, check whether the answer is already in your context from an earlier search or fetched page. Do not re-search a topic you have already covered.",
  "- One well-chosen query usually suffices; avoid firing many near-identical query variants on the same topic.",
  "- If a fetched page is a JavaScript shell with little content, prefer the site's docs/API or a different source instead of retrying URL variants.",
  "- Once you have enough data to answer, stop searching and answer.",
].join("\n");

export const Config = z.object({
  enabled: z.boolean().default(true)
    .description({ zh: "启用智能联网搜索与网页抓取提供方", en: "Enable smart web search and fetch providers" }),
  autoTakeover: z.boolean().default(true)
    .description({ zh: "启动时自动接管未修改/出厂默认的 web_search 与 web_fetch 提供方", en: "Automatically take over factory-default web_search / web_fetch providers on startup" }),
  engines: z.array(z.string()).default(["bing", "baidu", "exa", "tavily", "ddg-lite"])
    .description({ zh: "启用的搜索引擎：bing、baidu、exa、tavily、ddg-lite", en: "Enabled search engines: bing, baidu, exa, tavily, ddg-lite" }),
  proxyUrl: z.string().default("")
    .description({
      zh: "海外检索/抓取代理地址（支持 http:// 与 socks5://，如 http://127.0.0.1:7897 或 socks5://127.0.0.1:10808 或端口 7890）；留空=自动探测（未检测到时走直连/TUN）；direct=强制直连。",
      en: "Proxy URL or port for overseas search & fetch (supports http:// and socks5://, e.g. 7897 or socks5://127.0.0.1:10808); blank = auto-detect (direct/TUN if none); 'direct' = disable proxy.",
    }),
  defaultProxyPort: z.number().default(7890)
    .description({
      zh: "自定义优先探测端口（默认 7890）；仅在该端口实际监听有效代理协议时才会选用，不会强塞无效端口。",
      en: "Preferred local proxy port to probe first (default 7890); only used if an active HTTP/SOCKS5 proxy is listening.",
    }),
  baiduHost: z.string().default("https://www.baidu.com/s")
    .description({ zh: "百度搜索直连地址", en: "Baidu search endpoint" }),
  bingMarket: z.string().default("")
    .description({ zh: "Bing mkt 参数（留空由服务端自动判断，海外出口强制 zh-CN 可能返回空结果）", en: "Optional Bing market parameter (leave empty to auto-detect)" }),
  bingDirectHost: z.string().default("https://cn.bing.com/search")
    .description({ zh: "国内查询直连 Bing 地址", en: "Direct Bing endpoint for CJK queries" }),
  bingProxyHost: z.string().default("https://www.bing.com/search")
    .description({ zh: "海外查询代理 Bing 地址", en: "Proxied Bing endpoint for international queries" }),
  exaApiKey: z.string().default("")
    .description({ zh: "可选 Exa API Key（留空自动走免费匿名 MCP 通道）", en: "Optional Exa API Key (leave blank for keyless anonymous MCP tier)" }),
  tavilyApiKey: z.string().default("")
    .description({ zh: "可选 Tavily API Key（留空自动走免费 keyless 通道）", en: "Optional Tavily API Key (leave blank for keyless tier)" }),
  blockedDomains: z.array(z.string()).default([])
    .description({ zh: "域名黑名单（命中的搜索结果会被自动过滤并由后续结果补位）", en: "Domain blocklist (excluded from search results)" }),
  allowFakeIpCidrs: z.array(z.string()).default(["198.18.0.0/15"])
    .description({ zh: "SSRF 防护下允许的透明代理 Fake-IP 网段（默认放行 Clash/mihomo 198.18.0.0/15）", en: "Fake-IP CIDRs permitted by SSRF guard (defaults to Clash/mihomo 198.18.0.0/15)" }),
  maxResults: z.number().default(8)
    .description({ zh: "单次搜索默认返回结果数", en: "Default max results per search" }),
  perEngineTimeoutMs: z.number().default(10000)
    .description({ zh: "单个搜索引擎超时时间（毫秒）", en: "Per-engine request timeout (ms)" }),
  searchBudgetMs: z.number().default(16000)
    .description({ zh: "多引擎 hedge 兜底总预算（毫秒）", en: "Total search budget across hedged engines (ms)" }),
  hedgeMs: z.number().default(3000)
    .description({ zh: "首引擎无响应多少毫秒后并行启动下一个引擎（0=纯串行）", en: "Delay before launching next engine in parallel (ms, 0=serial)" }),
  fetchTimeoutMs: z.number().default(20000)
    .description({ zh: "网页抓取单次超时时间（毫秒，建议 15000~25000 以减少 timeout）", en: "Web fetch timeout (ms)" }),
  fetchMaxBytes: z.number().default(5000000)
    .description({ zh: "单页最大读取字节数", en: "Maximum fetched response bytes" }),
  fetchMaxChars: z.number().default(100000)
    .description({ zh: "单页最大返回字符数", en: "Maximum returned characters per page" }),
  fetchCacheTtlMs: z.number().default(180000)
    .description({ zh: "网页抓取短期缓存有效期（毫秒，0=关闭，默认 3 分钟）", en: "Web fetch cache TTL in ms (0=disabled, default 3 min)" }),
  cacheTtlMs: z.number().default(300000)
    .description({ zh: "搜索结果缓存有效期（毫秒，0=关闭）", en: "Search cache TTL in ms (0=disabled)" }),
  cacheMaxEntries: z.number().default(50)
    .description({ zh: "最大搜索缓存条数", en: "Maximum cached search queries" }),
  searchHygiene: z.boolean().default(true)
    .description({ zh: "重复相近搜索提醒（节省步数与 token）", en: "Warn on near-duplicate searches in a turn" }),
  hygieneGuidance: z.boolean().default(true)
    .description({ zh: "在系统提示词注入精简搜索引导", en: "Inject search-hygiene guidance section" }),
  spaExtraction: z.boolean().default(true)
    .description({ zh: "自动提取 SPA 空壳页内嵌 JSON 数据（Next.js/Nuxt/JSON-LD）", en: "Recover embedded JSON from JS-shell pages" }),
  spaMaxChars: z.number().default(40000)
    .description({ zh: "SPA 数据提取最大输出字符数", en: "Maximum chars for extracted SPA JSON" }),
  boilerplatePruning: z.boolean().default(true)
    .description({ zh: "网页正文去噪（抓取大型网页时剔除导航/页脚/侧栏以大幅节省 token）", en: "Strip nav/footer/aside boilerplate on large HTML pages to save tokens" }),
});

export function apply(ctx, config) {
  if (config.enabled === false) return;
  const cfg = {
    bingMarket: String(config.bingMarket ?? "").trim(),
    bingDirectHost: String(config.bingDirectHost ?? "").trim() || "https://cn.bing.com/search",
    bingProxyHost: String(config.bingProxyHost ?? "").trim() || "https://www.bing.com/search",
    baiduHost: String(config.baiduHost ?? "").trim() || "https://www.baidu.com/s",
    exaApiKey: String(config.exaApiKey ?? "").trim(),
    tavilyApiKey: String(config.tavilyApiKey ?? "").trim(),
    blockedDomains: Array.isArray(config.blockedDomains) ? config.blockedDomains : [],
    allowFakeIpCidrs: Array.isArray(config.allowFakeIpCidrs) ? config.allowFakeIpCidrs : ["198.18.0.0/15"],
    perEngineTimeoutMs: config.perEngineTimeoutMs > 0 ? config.perEngineTimeoutMs : 10000,
    searchBudgetMs: config.searchBudgetMs > 0 ? config.searchBudgetMs : 16000,
    hedgeMs: config.hedgeMs >= 0 ? config.hedgeMs : 3000,
    fetchTimeoutMs: config.fetchTimeoutMs > 0 ? config.fetchTimeoutMs : 20000,
    fetchMaxBytes: config.fetchMaxBytes > 0 ? config.fetchMaxBytes : 5000000,
    fetchMaxChars: config.fetchMaxChars > 0 ? config.fetchMaxChars : 100000,
    fetchCacheTtlMs: config.fetchCacheTtlMs >= 0 ? config.fetchCacheTtlMs : 180000,
    fetchCacheMaxEntries: 30,
    cacheTtlMs: config.cacheTtlMs >= 0 ? config.cacheTtlMs : 300000,
    cacheMaxEntries: config.cacheMaxEntries > 0 ? config.cacheMaxEntries : 50,
    spaExtraction: config.spaExtraction !== false,
    spaMaxChars: config.spaMaxChars > 0 ? config.spaMaxChars : 40000,
    boilerplatePruning: config.boilerplatePruning !== false,
  };
  const maxResults = config.maxResults > 0 ? config.maxResults : 8;
  const engines = (config.engines ?? ["bing", "baidu", "exa", "tavily", "ddg-lite"]).filter((e) => VALID_ENGINES.has(e));
  const rawProxy = String(config.proxyUrl ?? "").trim();
  const maskedConfiguredProxy = maskProxyUrl(rawProxy);
  const proxyUrlMasked = Boolean(rawProxy && maskedConfiguredProxy !== rawProxy);
  const defaultProxyPort = Number.isInteger(config.defaultProxyPort) && config.defaultProxyPort >= 1 && config.defaultProxyPort <= 65535
    ? config.defaultProxyPort
    : 7890;
  const autoTakeover = config.autoTakeover !== false;

  const proxyResolver = createProxyResolver({
    configuredProxy: rawProxy,
    defaultProxyPort,
    ttlMs: 30000,
  });

  void proxyResolver.resolve(true).catch(() => {});

  const resolveProxy = () => proxyResolver.resolve(false);
  const searchProvider = makeSearchProvider({ cfg, engines, maxResults, resolveProxy });
  const fetchProvider = makeFetchProvider({ cfg, resolveProxy });

  ctx.effect(() => {
    const d1 = ctx.web.registerSearchProvider(searchProvider);
    const d2 = ctx.web.registerFetchProvider(fetchProvider);
    return () => { try { d1(); } catch {} try { d2(); } catch {} };
  }, "dsh-smart-websearch: web providers");

  // Safe runtime takeover (only when unset or at factory defaults; never stomps explicit third-party providers).
  let activeSettings = null;
  let takeoverHalted = false;

  const getProviderStatus = () => {
    const s = readProviderSelection(ctx.web, "searchProvider").current ?? null;
    const f = readProviderSelection(ctx.web, "fetchProvider").current ?? null;
    return {
      searchProvider: s,
      fetchProvider: f,
      searchManaged: s === searchProvider.id,
      fetchManaged: f === fetchProvider.id,
    };
  };

  const applyLegacyAssigns = (legacyAssigns) => {
    for (const [prop, val] of legacyAssigns) ctx.web[prop] = val;
  };

  const restoreOfficialProviders = async (hostCtx) => {
    takeoverHalted = true;
    const settingsRef = activeSettings;
    const entry = ctx.fiber?.entry ?? hostCtx?.fiber?.entry;
    const editor = hostCtx?.get?.("configEditor") ?? ctx.get?.("configEditor");
    if (entry !== undefined && editor !== undefined) {
      await editor.edit(entry, (current) => ({ ...(current ?? {}), autoTakeover: false }));
    }

    const { ops, legacyAssigns, fields } = planProviderRestore(ctx.web, {
      searchProviderId: searchProvider.id,
      fetchProviderId: fetchProvider.id,
    });
    applyLegacyAssigns(legacyAssigns);
    if (ops.length > 0 && typeof settingsRef?.mutate === "function") {
      await settingsRef.mutate("web", ops);
    }
    return { changed: fields.length > 0, fields, autoTakeover: false, status: getProviderStatus() };
  };

  ctx.inject(["settings"], (sctx) => {
    sctx.effect(() => {
      activeSettings = sctx.settings;
      return () => { activeSettings = null; };
    });
    if (!autoTakeover || takeoverHalted) return;
    const { ops, legacyAssigns } = planProviderTakeover(ctx.web, {
      searchProviderId: searchProvider.id,
      fetchProviderId: fetchProvider.id,
    });
    applyLegacyAssigns(legacyAssigns);

    if (ops.length > 0 && typeof sctx.settings?.mutate === "function") {
      void Promise.resolve(sctx.settings.mutate("web", ops)).catch((err) => {
        ctx.logger?.warn?.(`dsh-smart-websearch: runtime takeover failed (${err?.message ?? err})`);
      });
    }
  });

  // Optional HTTP routes for the Settings UI panel (inactive in headless/test contexts).
  ctx.inject(["webServer"], (host) => {
    let connectionCtx = host;
    const injectAuth = typeof host.inject === "function" ? host.inject.bind(host) : ctx.inject.bind(ctx);
    injectAuth(["connection.authentication"], (actx) => {
      connectionCtx = actx;
      actx.effect(() => () => { if (connectionCtx === actx) connectionCtx = host; });
    });
    const getConnection = () => {
      try { return connectionCtx.get("connection"); } catch { return undefined; }
    };

    host.effect(
      () => mountSmartWebsearchRoutes(host, {
        proxyResolver,
        getConnection,
        entry: ctx.fiber?.entry,
        maskedProxySentinel: proxyUrlMasked ? maskedConfiguredProxy : null,
        testEngine: (engineName, query) => searchProvider.testEngine(engineName, query),
        restoreOfficialProviders: () => restoreOfficialProviders(host),
        getSnapshot: () => ({
          config: {
            proxyUrl: maskedConfiguredProxy,
            proxyUrlMasked,
            defaultProxyPort,
            engines,
            hasExaApiKey: Boolean(cfg.exaApiKey),
            hasTavilyApiKey: Boolean(cfg.tavilyApiKey),
            blockedDomains: cfg.blockedDomains,
            fetchTimeoutMs: cfg.fetchTimeoutMs,
            perEngineTimeoutMs: cfg.perEngineTimeoutMs,
            searchBudgetMs: cfg.searchBudgetMs,
            fetchCacheTtlMs: cfg.fetchCacheTtlMs,
            spaExtraction: cfg.spaExtraction,
            boilerplatePruning: cfg.boilerplatePruning,
            searchHygiene: config.searchHygiene !== false,
            hygieneGuidance: config.hygieneGuidance !== false,
            autoTakeover: autoTakeover && !takeoverHalted,
          },
          engineStats: searchProvider.getStats(),
          providerStatus: getProviderStatus(),
        }),
      }),
      "dsh-smart-websearch: http routes",
    );
  });

  if (config.hygieneGuidance !== false) {
    ctx.systemPrompt.section({ name: "dsh-smart-websearch:hygiene", order: 10160, interpolate: false, text: HYGIENE_GUIDANCE });
  }

  if (config.searchHygiene !== false) {
    const states = new WeakMap();
    const stateOf = (agent) => {
      let s = states.get(agent);
      if (!s) { s = { queries: [], searches: 0, fetches: 0, lastAdvisory: 0 }; states.set(agent, s); }
      return s;
    };
    ctx.on("agent/pre-step", ({ agent, messages }, next) => {
      if (messages.some((m) => m.source?.kind === "user")) states.delete(agent);
      return next();
    });
    ctx.on("tools/post-execute", async (exec, _result, next) => {
      const downstream = await next();
      if (!exec.agent) return downstream;
      const s = stateOf(exec.agent);
      if (exec.name === "web_fetch") { s.fetches += 1; return downstream; }
      if (exec.name !== "web_search") return downstream;
      const a = exec.arguments ?? {};
      const queries = Array.isArray(a.queries) ? a.queries : (a.query ? [a.query] : []);
      s.searches += 1;
      let dupExample = null;
      for (const q of queries) {
        for (const prev of s.queries) {
          if (querySimilarity(q, prev) >= 0.55) { dupExample = prev; break; }
        }
        if (dupExample) break;
      }
      for (const q of queries) s.queries.push(q);
      if (s.queries.length > 60) s.queries.splice(0, s.queries.length - 60);
      if (!dupExample || s.searches < 3 || (s.searches - s.lastAdvisory) < 3) return downstream;
      s.lastAdvisory = s.searches;
      const advisory = createUserMessage({
        content: [{ type: "text", text: `搜索提示：本轮已多次搜索相近主题（如 "${dupExample}"），并抓取了 ${s.fetches} 个页面。相关数据可能已在上下文中——请先利用已有结果作答，仅在确实需要新角度/新数据时再联网搜索，避免重复搜索同一主题。` }],
        source: { kind: "dsh-smart-websearch", form: "notice", summary: "search-hygiene" },
      });
      const additionalContexts = [advisory, ...(downstream.additionalContexts ?? [])];
      if (downstream.kind === "block") return { kind: "block", feedback: downstream.feedback, additionalContexts };
      return { ...downstream, additionalContexts };
    });
  }
}
