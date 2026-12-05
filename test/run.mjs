import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import zlib from "node:zlib";
import {
  makeSearchProvider,
  makeFetchProvider,
  createEngineStats,
  searchBing,
  searchBaidu,
  searchDdgLite,
  searchExa,
  searchTavily,
  searchWithHedge,
} from "../lib/engines.js";
import {
  assertPublicUrl,
  classifyEngineError,
  connectHttpTunnel,
  connectSocks5Tunnel,
  httpFetch,
  isPublicAddress,
  maskProxyUrl,
  querySimilarity,
  redactSecrets,
  safeSlice,
  stripLoneSurrogates,
  stripTrackingParams,
} from "../lib/net.js";
import {
  createProxyResolver,
  normalizeProxyInput,
  probeProxyPort,
} from "../lib/proxy-detect.js";
import {
  checkBridgeAccess,
  mountSmartWebsearchRoutes,
  planProviderRestore,
  planProviderTakeover,
} from "../lib/routes.js";

const baseCfg = {
  bingMarket: "",
  bingDirectHost: "https://cn.bing.com/search",
  bingProxyHost: "https://www.bing.com/search",
  baiduHost: "https://www.baidu.com/s",
  perEngineTimeoutMs: 8000,
  searchBudgetMs: 12000,
  hedgeMs: 40,
  fetchTimeoutMs: 8000,
  fetchMaxBytes: 5000000,
  fetchMaxChars: 100,
  fetchCacheTtlMs: 180000,
  fetchCacheMaxEntries: 30,
  cacheTtlMs: 0,
  cacheMaxEntries: 50,
  blockedDomains: [],
};

const htmlRes = (html, status = 200, url = "https://x/") => ({
  ok: status >= 200 && status < 400,
  status,
  url,
  text: async () => html,
  json: async () => JSON.parse(html),
  headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
  body: null,
});

const jsonRes = (obj, status = 200) => ({
  ok: status >= 200 && status < 400,
  status,
  url: "https://api.example/",
  text: async () => JSON.stringify(obj),
  json: async () => obj,
  headers: new Headers({ "content-type": "application/json; charset=utf-8" }),
  body: null,
});

function streamRes(content, contentType, status = 200, url = "https://x/final") {
  const bytes = new TextEncoder().encode(content);
  return {
    ok: status >= 200 && status < 400,
    status,
    url,
    headers: new Headers({ "content-type": contentType }),
    body: {
      async cancel() {},
      getReader() {
        let done = false;
        return {
          async read() {
            if (done) return { done: true };
            done = true;
            return { done: false, value: bytes };
          },
          async cancel() {},
        };
      },
    },
  };
}

const bingHtml = (items) =>
  `<html><body><ol id="b_results">${items.map(([t, u, s]) =>
    `<li class="b_algo"><h2><a href="${u}">${t}</a></h2><p>${s}</p></li>`).join("")}</ol></body></html>`;

const ddgHtml = (items) =>
  `<html><body><table>${items.map(([t, u, s]) =>
    `<tr><td><a class="result-link" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(u)}&rut=x">${t}</a></td></tr><tr><td class="result-snippet">${s}</td></tr>`).join("")}</table></body></html>`;

let passed = 0;
const ok = (c, l) => { assert.ok(c, l); passed++; console.log("  ✓", l); };

// T1 Bing: ck/a unwrap, timeRange, relevance guard, anti-bot throw
console.log("T1 bing parsing, timeRange, relevance & anti-bot");
{
  const ck = "https://www.bing.com/ck/a?u=a1" + Buffer.from("https://example.com/real?utm_source=bing&id=42").toString("base64url");
  let seenUrl = "";
  const fetchStub = async (url) => {
    seenUrl = String(url);
    return htmlRes(bingHtml([["Example Title", ck, "A snippet about postgresql install"]]));
  };
  const s = await searchBing("postgresql install", 8, { timeRange: "week" }, undefined, baseCfg, null, fetchStub);
  ok(s.length === 1 && s[0].url === "https://example.com/real?id=42", "ck/a unwrapped & utm_source stripped");
  ok(seenUrl.includes("filters=ex1%3A%22ez2%22"), "bing timeRange filter parameter added");

  let absUrl = "";
  await searchBing("postgresql install", 8, { timeRange: "2026-11-30" }, undefined, baseCfg, null, async (u) => {
    absUrl = String(u);
    return htmlRes(bingHtml([["PostgreSQL Install", "https://pg.example/", "postgresql install"]]));
  });
  ok(absUrl.includes("filters=ex1%3A%22ez5_"), "bing string absolute date uses ez5 range");

  const garbageStub = async () => htmlRes(bingHtml([["豆包快捷键", "https://a.com", "豆包"], ["知乎荒原", "https://b.com", "知乎"]]));
  const garbage = await searchBing("postgresql 命令行 安装", 8, {}, undefined, baseCfg, null, garbageStub);
  ok(garbage.length === 0, "unrelated SERP rejected");

  const relevantStub = async () => htmlRes(bingHtml([["PostgreSQL Official", "https://postgresql.org", "database"], ["PostgreSQL Downloads", "https://postgresql.org/download", "install"]]));
  const good = await searchBing("postgresql 命令行 安装", 8, {}, undefined, baseCfg, null, relevantStub);
  ok(good.length === 2, "relevant results accepted for mixed CJK+EN query");

  const pseudoStub = async () => htmlRes(bingHtml([
    ["Popular 3D models", "https://sketchfab.com/3d-models", "3D models"],
    ["Models.com", "https://models.com/", "Fashion models"],
  ]));
  const pseudo = await searchBing("what is model context protocol", 8, {}, undefined, baseCfg, null, pseudoStub);
  ok(pseudo.length === 0, "pseudo-relevant single-word hits rejected for multi-word query");

  let botErr = null;
  try {
    await searchBing("postgresql", 8, {}, undefined, baseCfg, null, async () => htmlRes("<html>captcha</html>", 202));
  } catch (e) { botErr = e; }
  ok(botErr && /bot-wall/i.test(botErr.message), "bing HTTP 202 throws bot-wall error (not swallowed)");

  const anomalySerp = await searchBing(
    "anomaly captcha",
    8,
    {},
    undefined,
    baseCfg,
    null,
    async () => htmlRes(`<title>anomaly captcha</title><input value="anomaly captcha">` + bingHtml([["Anomaly Captcha Solver", "https://sec.example/ac", "anomaly captcha guide"]])),
  );
  ok(anomalySerp.length === 1, "valid SERP for 'anomaly captcha' query not false-flagged as bot-wall");

  let realChallengeErr = null;
  try {
    await searchBing("postgresql", 8, {}, undefined, baseCfg, null, async () => htmlRes("<html><body>Please complete captcha verification</body></html>", 200));
  } catch (e) { realChallengeErr = e; }
  ok(realChallengeErr && /bot-wall/i.test(realChallengeErr.message), "HTTP 200 captcha page without results still throws bot-wall");
}

// T2 Baidu: mu direct extraction, HEAD redirect fallback, gpc timeRange, wappass detection
console.log("T2 baidu mu extraction, redirect fallback & anti-bot");
{
  let redirectHits = 0;
  let baiduReqUrl = "";
  const baiduPage = `<html><body>
    <div class="result c-container" mu="http://nourl.ubs.baidu.com/279"><span>placeholder</span></div>
    <div class="result c-container" mu="http://28608.recommend_list.baidu.com"><span>rec</span></div>
    <div class="result c-container" mu="https://real-mu.example/doc"><h3><a href="http://www.baidu.com/link?url=abc">Test 百度直出</a></h3><span class="content-right">测试查询 百度直出</span></div>
    <div class="result c-container" mu="http://nourl.ubs.baidu.com/999"><h3><a href="http://www.baidu.com/link?url=xyz">Test 跳转解析</a></h3><div class="c-abstract">测试查询 跳转</div></div>
  </body></html>`;
  const fetchStub = async (url, opts) => {
    const s = String(url);
    if (s.includes("baidu.com/s")) {
      baiduReqUrl = s;
      return htmlRes(baiduPage);
    }
    if (s.includes("baidu.com/link?")) {
      redirectHits++;
      assert.equal(opts.method, "HEAD");
      return { ok: false, status: 302, headers: new Headers({ location: "https://redirected.example/target" }), body: null };
    }
    throw new Error("unexpected url " + s);
  };
  const s = await searchBaidu("测试查询", 8, { timeRange: "day" }, undefined, baseCfg, fetchStub);
  ok(s.length === 2, "baidu parsed both mu and link items");
  ok(s[0].url === "https://real-mu.example/doc", "mu attribute used directly");
  ok(s[1].url === "https://redirected.example/target", "link? resolved via HEAD");
  ok(redirectHits === 1, "mu item skipped redirect request");
  ok(baiduReqUrl.includes("gpc=stf%3D"), "baidu gpc timeRange parameter added");

  let wappassErr = null;
  try {
    await searchBaidu("测试查询", 8, {}, undefined, baseCfg, async () => htmlRes("<html>百度安全验证</html>", 200, "https://wappass.baidu.com/"));
  } catch (e) { wappassErr = e; }
  ok(wappassErr && /bot-wall/i.test(wappassErr.message), "baidu wappass throws bot-wall error");

  const baiduBlockedPage = `<html><body>
    <div class="result c-container" mu="https://spam.csdn.net/1"><h3><a href="https://spam.csdn.net/1">测试 A</a></h3><span class="content-right">测试查询 A</span></div>
    <div class="result c-container" mu="https://ok1.example/1"><h3><a href="https://ok1.example/1">测试 B</a></h3><span class="content-right">测试查询 B</span></div>
    <div class="result c-container" mu="https://ok2.example/2"><h3><a href="https://ok2.example/2">测试 C</a></h3><span class="content-right">测试查询 C</span></div>
  </body></html>`;
  const baiduRep = await searchBaidu("测试查询", 2, {}, undefined, { ...baseCfg, blockedDomains: ["csdn.net"] }, async () => htmlRes(baiduBlockedPage));
  ok(baiduRep.length === 2 && baiduRep[0].url === "https://ok1.example/1" && baiduRep[1].url === "https://ok2.example/2", "baidu replaces blocked domain from later results");

  // Ads, aladdin cards and Baidu-owned non-content cards must never reach the results
  const baiduAdPage = `<html><body>
    <div class="result c-container" tpl="www_index" mu="https://ad.example/landing"><h3><a href="https://www.baidu.com/baidu.php?url=a00000ABC">测试查询 广告 TRAE</a></h3><span class="content-right">测试查询 广告</span><span class="ec-tuiguang ecfc-tuiguang" data-tuiguang='{"linkLabel":"商业推广"}'>广告</span></div>
    <div class="result-op c-container" tpl="jy_wenku_wenshu" mu="http://wenku.baidu.com/search?fr=aladdin266&amp;ind=0&amp;word=测试查询"><h3><a href="http://www.baidu.com/link?url=wenku">测试查询 文库攻略</a></h3><span class="content-right">测试查询 文库</span></div>
    <div class="result-op c-container" tpl="ai_search_recommend" mu="http://nourl.ubs.baidu.com/61673"><h3><a href="https://chat.baidu.com/search?dyTabStr=MCwx">测试查询 文心助手</a></h3><span class="content-right">测试查询 AI</span></div>
    <div class="result c-container" mu="https://organic.example/1"><h3><a href="http://www.baidu.com/link?url=ok">测试查询 正常结果</a></h3><span class="content-right">测试查询 正常</span></div>
    <div class="result c-container" mu="https://baike.baidu.com/item/测试查询"><h3><a href="http://www.baidu.com/link?url=baike">测试查询 百科</a></h3><span class="content-right">测试查询 百科</span></div>
  </body></html>`;
  let adRedirectHits = 0;
  const baiduAds = await searchBaidu("测试查询", 8, {}, undefined, baseCfg, async (url, opts) => {
    const s = String(url);
    if (s.includes("baidu.com/s")) return htmlRes(baiduAdPage);
    adRedirectHits++;
    throw new Error("unexpected url " + s);
  });
  ok(baiduAds.length === 2 && baiduAds[0].url === "https://organic.example/1" && baiduAds[1].url === "https://baike.baidu.com/item/测试查询", "baidu drops ad / aladdin / AI-card results and keeps organic + baike");
  ok(!baiduAds.some((r) => /baidu\.php|wenku\.baidu\.com|chat\.baidu\.com|ad\.example/.test(r.url)), "no ad redirect, wenku aladdin or chat.baidu URL leaks into results");
  ok(adRedirectHits === 0, "ad / aladdin cards are dropped before any redirect request");

  // Natural Baidu content hosts must survive (only ads, tracking params and product cards are dropped)
  const baiduNaturalPage = `<html><body>
    <div class="result c-container" mu="https://wenku.baidu.com/view/abc123"><h3><a href="http://www.baidu.com/link?url=w1">测试查询 文库文档</a></h3><span class="content-right">测试查询 文库</span></div>
    <div class="result c-container" mu="https://xueshu.baidu.com/paper/xyz"><h3><a href="http://www.baidu.com/link?url=w2">测试查询 学术论文</a></h3><span class="content-right">测试查询 学术</span></div>
    <div class="result c-container" mu="https://haokan.baidu.com/v/123"><h3><a href="http://www.baidu.com/link?url=w3">测试查询 好看视频</a></h3><span class="content-right">测试查询 视频</span></div>
    <div class="result c-container" mu="https://pan.baidu.com/s/abc"><h3><a href="http://www.baidu.com/link?url=w4">测试查询 网盘资源</a></h3><span class="content-right">测试查询 网盘</span></div>
  </body></html>`;
  const baiduNatural = await searchBaidu("测试查询", 8, {}, undefined, baseCfg, async () => htmlRes(baiduNaturalPage));
  ok(baiduNatural.length === 4, "natural wenku / xueshu / haokan / pan results are kept");

  // Third-party affiliate / click-tracking redirects are not source pages
  const baiduAffiliatePage = `<html><body>
    <div class="result c-container" mu="https://s.click.taobao.com/t?e=abc123"><h3><a href="http://www.baidu.com/link?url=aff">测试查询 淘宝推广</a></h3><span class="content-right">测试查询 推广</span></div>
    <div class="result c-container" mu="https://item.taobao.com/item.htm?id=1"><h3><a href="http://www.baidu.com/link?url=tb">测试查询 淘宝商品</a></h3><span class="content-right">测试查询 商品</span></div>
  </body></html>`;
  const baiduAff = await searchBaidu("测试查询", 8, {}, undefined, baseCfg, async () => htmlRes(baiduAffiliatePage));
  ok(baiduAff.length === 1 && baiduAff[0].url === "https://item.taobao.com/item.htm?id=1", "affiliate click-tracking link dropped, normal taobao item kept");

  // Filtered cards must be topped up from later organic results instead of shrinking the list
  const noiseCards = Array.from({ length: 12 }, (_, i) =>
    `<div class="result c-container" mu="http://nourl.ubs.baidu.com/${i}"><h3><a href="https://chat.baidu.com/search?i=${i}">测试查询 卡片${i}</a></h3><span class="content-right">测试查询</span></div>`).join("");
  const organicCards = Array.from({ length: 8 }, (_, i) =>
    `<div class="result c-container" mu="https://organic${i}.example/${i}"><h3><a href="http://www.baidu.com/link?url=o${i}">测试查询 自然${i}</a></h3><span class="content-right">测试查询</span></div>`).join("");
  const baiduFilled = await searchBaidu("测试查询", 8, {}, undefined, baseCfg, async (url) => {
    const s = String(url);
    if (s.includes("baidu.com/s")) return htmlRes(`<html><body>${noiseCards}${organicCards}</body></html>`);
    throw new Error("unexpected url " + s);
  });
  ok(baiduFilled.length === 8 && baiduFilled.every((r) => r.url.startsWith("https://organic")), "filtered cards are topped up from later organic results (8/8)");
}

// T3 DDG-Lite: uddg decode, relevance & anti-bot
console.log("T3 ddg-lite parsing, relevance & anti-bot");
{
  let ddgUrl = "";
  const s = await searchDdgLite("model context protocol", 8, { timeRange: "week" }, undefined, baseCfg, undefined, async (u) => {
    ddgUrl = String(u);
    return htmlRes(ddgHtml([["MCP Intro", "https://modelcontextprotocol.io/intro", "MCP is a standard"]]));
  });
  ok(s.length === 1 && s[0].url === "https://modelcontextprotocol.io/intro", "uddg decoded");
  ok(ddgUrl.includes("df=w"), "ddg df=w timeRange set");
}

// T4 Exa (MCP JSON + SSE & REST) + Tavily (keyless & BYOK)
console.log("T4 exa (keyless MCP JSON/SSE + REST) & tavily");
{
  const sseBody = `event: message\ndata: ${JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: {
      content: [{
        type: "text",
        text: "Title: Exa SSE Doc\nURL: https://exa.example/doc?utm_medium=ai\nPublished: 2026-10-01\nHighlights:\nGreat match here",
      }],
    },
  })}\n\n`;
  const rMcp = await searchExa("exa test", 5, {}, undefined, baseCfg, undefined, async () => ({
    ok: true, status: 200, text: async () => sseBody, headers: new Headers({ "content-type": "text/event-stream" }),
  }));
  ok(rMcp.length === 1 && rMcp[0].url === "https://exa.example/doc" && rMcp[0].publishedAt === "2026-10-01", "exa keyless MCP SSE parsed");

  let sawAuth = "";
  const rRest = await searchExa("exa rest", 5, { timeRange: { days: 7 } }, undefined, { ...baseCfg, exaApiKey: "exa-secret-123" }, undefined, async (_u, opts) => {
    sawAuth = opts.headers.authorization;
    return jsonRes({ results: [{ url: "https://exa-rest.example/", title: "Rest", highlights: ["hi"] }] });
  });
  ok(sawAuth === "Bearer exa-secret-123" && rRest.length === 1, "exa REST uses Bearer auth");

  let tavilyHeaders = null;
  const rTav = await searchTavily("tavily query", 5, { timeRange: "month" }, undefined, baseCfg, undefined, async (_u, opts) => {
    tavilyHeaders = opts.headers;
    return jsonRes({ results: [{ url: "https://tav.example/1", title: "T1", content: "c1" }] });
  });
  ok(tavilyHeaders["x-tavily-access-mode"] === "keyless" && rTav.length === 1, "tavily keyless header sent & parsed");
}

// T5 Hedge, cooldown skipping, inflight dedup, cacheKey timeRange, blockedDomains
console.log("T5 hedge, cooldown, inflight dedup, cacheKey & blockedDomains");
{
  let bingCalls = 0;
  let baiduCalls = 0;
  const fetchStub = async (url) => {
    const s = String(url);
    if (s.includes("bing.com")) { bingCalls++; return htmlRes("<html>captcha</html>", 202); }
    baiduCalls++;
    return htmlRes(`<html><body>
      <div class="result c-container" mu="https://spam.csdn.net/a"><h3><a href="https://spam.csdn.net/a">测试 Spam</a></h3><span class="content-right">测试查询</span></div>
      <div class="result c-container" mu="https://good.example/b"><h3><a href="https://good.example/b">测试 Good</a></h3><span class="content-right">测试查询</span></div>
    </body></html>`);
  };
  const provider = makeSearchProvider({
    cfg: { ...baseCfg, cacheTtlMs: 300000, blockedDomains: ["csdn.net"] },
    engines: ["bing", "baidu"],
    maxResults: 5,
    proxy: null,
    fetchImpl: fetchStub,
  });

  // Concurrent identical calls -> inflight deduplication
  const [p1, p2] = await Promise.all([
    provider.search({ query: "测试查询", maxResults: 5 }),
    provider.search({ query: "测试查询", maxResults: 5 }),
  ]);
  ok(p1.sources.length === 1 && p1.sources[0].url === "https://good.example/b", "blockedDomains filtered csdn.net and kept good result");
  ok(p2.deduplicated === true || p2.cached === true, "concurrent identical search deduplicated");
  ok(bingCalls === 1 && baiduCalls === 1, "inflight executed only once per engine");

  // Second call with different query -> bing-cn is cooling from bot-wall so skipped directly!
  await provider.search({ query: "测试第二个查询", maxResults: 5 });
  ok(bingCalls === 1, "cooling bing-cn skipped on subsequent search");

  // Keyless HTML 403 -> bot-wall (300s short cooldown), NOT permanent auth lock
  let bing403Calls = 0;
  const p403 = makeSearchProvider({
    cfg: { ...baseCfg, cacheTtlMs: 0 },
    engines: ["bing", "baidu"],
    maxResults: 5,
    proxy: null,
    fetchImpl: async (url) => {
      if (String(url).includes("bing.com")) { bing403Calls++; return htmlRes("Forbidden", 403); }
      return htmlRes(`<html><body><div class="result c-container" mu="https://ok.example/"><h3><a href="https://ok.example/">测试查询</a></h3><span class="content-right">测试查询</span></div></body></html>`);
    },
  });
  await p403.search({ query: "测试 403", maxResults: 3 });
  const s403 = p403.getStats().find((s) => s.name === "bing-cn");
  ok(bing403Calls === 1 && s403?.cooldownReason === "bot-wall" && s403?.coolingMs > 0 && s403?.coolingMs <= 300000, "keyless HTTP 403 classified as bot-wall (short cooldown, not permanent auth)");
  ok(classifyEngineError(new Error("exa HTTP 403"), { hasApiKey: true }) === "auth", "BYOK HTTP 403 classified as auth");

  // 3-engine hedge: E0 & E1 both slow -> E2 still launches at 2 * hedgeMs and wins
  const hedgeLog = [];
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const hedgeRes = await searchWithHedge([
    { name: "e0", fn: async (sig) => { hedgeLog.push("e0"); await delay(350); if (sig.aborted) throw new Error("aborted"); return []; } },
    { name: "e1", fn: async (sig) => { hedgeLog.push("e1"); await delay(350); if (sig.aborted) throw new Error("aborted"); return []; } },
    { name: "e2", fn: async () => { hedgeLog.push("e2"); return [{ url: "https://e2.example/" }]; } },
  ], { budgetMs: 500, hedgeMs: 35 });
  ok(hedgeRes.engine === "e2" && hedgeLog.length === 3, "3rd engine launches via chained hedge timer when 1st & 2nd are slow");

  // Different timeRange must NOT hit prior cache
  await provider.search({ query: "测试查询", maxResults: 5, timeRange: "day" });
  ok(baiduCalls === 3, "different timeRange bypassed cache");
  ok(provider.getStats().some((s) => s.name === "bing-cn" && s.coolingMs > 0), "engineStats exposes cooldown state");

  // Empty-streak cooldown: 3 consecutive empty answers -> short cooldown (a single niche miss never penalises)
  const st = createEngineStats();
  st.recordSuccess("e", 10, 0);
  st.recordSuccess("e", 10, 0);
  ok(!st.isCooling("e"), "two empty answers do not cool an engine");
  st.recordSuccess("e", 10, 0);
  const stSnap = st.snapshot().find((s) => s.name === "e");
  ok(st.isCooling("e") && stSnap?.cooldownReason === "empty" && stSnap.coolingMs > 0 && stSnap.coolingMs <= 300000, "third consecutive empty triggers a short empty cooldown");
  ok(!st.isCooling("e", Date.now() + 300001), "empty cooldown expires");
  st.recordSuccess("e", 10, 2);
  ok(!st.isCooling("e") && st.snapshot().find((s) => s.name === "e")?.emptyStreak === 0, "a successful answer clears the empty streak and cooldown");

  // An empty streak must never shorten or relabel a stronger cooldown (quota = 30 min)
  const stQ = createEngineStats();
  stQ.recordFailure("q", 10, new Error("exa quota exceeded"), { hasApiKey: false });
  const qBefore = stQ.snapshot().find((s) => s.name === "q");
  stQ.recordSuccess("q", 10, 0);
  stQ.recordSuccess("q", 10, 0);
  stQ.recordSuccess("q", 10, 0);
  const qAfter = stQ.snapshot().find((s) => s.name === "q");
  ok(qBefore?.cooldownReason === "quota" && qAfter?.cooldownReason === "quota" && qAfter.coolingMs >= qBefore.coolingMs - 100, "empty streak never shortens or relabels a stronger quota cooldown");

  const stB = createEngineStats();
  stB.recordFailure("b", 10, new Error("bing bot-wall challenge (HTTP 202)"), { hasApiKey: false });
  const bBefore = stB.snapshot().find((s) => s.name === "b");
  stB.recordSuccess("b", 10, 0);
  stB.recordSuccess("b", 10, 0);
  stB.recordSuccess("b", 10, 0);
  const bAfter = stB.snapshot().find((s) => s.name === "b");
  ok(bAfter?.cooldownReason === "bot-wall" && bAfter.coolingMs <= bBefore.coolingMs + 100, "empty streak never relabels or extends an active bot-wall cooldown");

  // Provider level: a persistently empty engine (Bing serving junk through this exit) is skipped after 3 empties
  let emptyBingCalls = 0;
  const pEmpty = makeSearchProvider({
    cfg: { ...baseCfg, cacheTtlMs: 0 },
    engines: ["bing", "baidu"],
    maxResults: 3,
    proxy: null,
    fetchImpl: async (url) => {
      if (String(url).includes("bing.com")) {
        emptyBingCalls++;
        return htmlRes(bingHtml([["新加坡模特经纪", "https://models.example/sg", "模特 经纪"]]));
      }
      return htmlRes(`<html><body><div class="result c-container" mu="https://ok.example/1"><h3><a href="https://ok.example/1">测试查询 结果</a></h3><span class="content-right">测试查询</span></div></body></html>`);
    },
  });
  for (const q of ["测试查询一", "测试查询二", "测试查询三", "测试查询四"]) {
    await pEmpty.search({ query: q, maxResults: 3 });
  }
  ok(emptyBingCalls === 3, "bing-cn skipped on the 4th search after 3 consecutive empty answers");
  ok(pEmpty.getStats().find((s) => s.name === "bing-cn")?.cooldownReason === "empty", "engineStats reports the empty cooldown reason");
}

// T6 Native Proxy Plumbing: HTTP auth, redirect res.url, SOCKS5, gzip/br + premature close
console.log("T6 HTTP proxy auth, redirect url, SOCKS5 & decompression safety");
{
  const origin = http.createServer((req, res) => {
    if (req.url === "/redir") {
      res.writeHead(302, { location: "/final" });
      res.end();
      return;
    }
    if (req.url === "/gzip") {
      res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
      res.end(zlib.gzipSync(Buffer.from("gzipped ok")));
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<html><body>proxied target</body></html>");
  });
  await new Promise((r) => origin.listen(0, "127.0.0.1", r));
  const originPort = origin.address().port;

  let seenProxyAuth = null;
  const httpProxy = http.createServer((req, res) => {
    seenProxyAuth = req.headers["proxy-authorization"] || null;
    const target = new URL(req.url);
    const up = http.request({
      host: target.hostname, port: target.port, path: target.pathname + target.search, method: req.method,
      headers: { ...req.headers, host: target.host },
    }, (ur) => {
      res.writeHead(ur.statusCode ?? 502, ur.headers);
      ur.pipe(res);
    });
    req.pipe(up);
  });
  await new Promise((r) => httpProxy.listen(0, "127.0.0.1", r));
  const httpProxyUrl = `http://alice:s3cr3t@127.0.0.1:${httpProxy.address().port}`;

  const fpHttp = makeFetchProvider({ cfg: baseCfg, proxy: httpProxyUrl, ssrfGuard: false });
  const rRedir = await fpHttp.fetch({ url: `http://127.0.0.1:${originPort}/redir` });
  ok(seenProxyAuth && seenProxyAuth.startsWith("Basic "), "plain HTTP proxy receives Proxy-Authorization");
  ok(rRedir.url === `http://127.0.0.1:${originPort}/final`, "redirected response preserves final res.url");

  const rGzip = await fpHttp.fetch({ url: `http://127.0.0.1:${originPort}/gzip` });
  ok(rGzip.body.content === "gzipped ok", "gzip response decompressed cleanly");

  // Mock SOCKS5 server (supports ATYP=0x01 IPv4 and ATYP=0x03 domain, connects to originPort)
  const socks5 = net.createServer((client) => {
    let stage = 0;
    let buf = Buffer.alloc(0);
    client.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 3) {
        buf = buf.subarray(3);
        stage = 1;
        client.write(Buffer.from([0x05, 0x00]));
      }
      if (stage === 1 && buf.length >= 7) {
        const atyp = buf[3];
        let host, addrEnd;
        if (atyp === 0x01) {
          if (buf.length < 10) return;
          host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          addrEnd = 8;
        } else {
          const len = buf[4];
          if (buf.length < 4 + 1 + len + 2) return;
          host = buf.subarray(5, 5 + len).toString("utf8");
          addrEnd = 5 + len;
        }
        const port = buf.readUInt16BE(addrEnd);
        const rest = buf.subarray(addrEnd + 2);
        stage = 2;
        buf = Buffer.alloc(0);
        const remote = net.connect({ host, port }, () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (rest.length) remote.write(rest);
          client.pipe(remote);
          remote.pipe(client);
        });
        remote.on("error", () => client.destroy());
      }
    });
  });
  await new Promise((r) => socks5.listen(0, "127.0.0.1", r));
  const socksUrl = `socks5://127.0.0.1:${socks5.address().port}`;
  const rSocks = await httpFetch(`http://127.0.0.1:${originPort}/page`, { proxy: socksUrl, timeoutMs: 3000 });
  ok(rSocks.status === 200 && (await rSocks.text()).includes("proxied target"), "SOCKS5 tunnel fetched HTTP origin");

  // SOCKS5 sticky-packet leftover bytes (reply + HTTP response delivered in ONE write) must not crash
  const stickySocks = net.createServer((client) => {
    let stage = 0;
    let buf = Buffer.alloc(0);
    client.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 3) {
        buf = buf.subarray(3);
        stage = 1;
        client.write(Buffer.from([0x05, 0x00]));
      } else if (stage === 1 && buf.length >= 7) {
        const len = buf[4];
        const need = 4 + 1 + len + 2;
        if (buf.length < need) return;
        stage = 2;
        const reply = Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]);
        const httpPayload = Buffer.from("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 13\r\n\r\nsticky-ok-123");
        client.end(Buffer.concat([reply, httpPayload]));
      }
    });
  });
  await new Promise((r) => stickySocks.listen(0, "127.0.0.1", r));
  const rSticky = await httpFetch("http://sticky.test/", { proxy: `socks5://127.0.0.1:${stickySocks.address().port}`, timeoutMs: 3000 });
  ok(rSticky.status === 200 && (await rSticky.text()) === "sticky-ok-123", "SOCKS5 sticky leftover bytes decoded without recursion crash");

  // 1-byte initial chunk deflate (both zlib-wrapped and raw deflate)
  const deflateServer = http.createServer((req, res) => {
    const payload = req.url === "/raw" ? zlib.deflateRawSync(Buffer.from("raw-deflate-ok")) : zlib.deflateSync(Buffer.from("zlib-deflate-ok"));
    res.writeHead(200, { "content-type": "text/plain", "content-encoding": "deflate" });
    res.write(payload.subarray(0, 1));
    setTimeout(() => res.end(payload.subarray(1)), 15);
  });
  await new Promise((r) => deflateServer.listen(0, "127.0.0.1", r));
  const defPort = deflateServer.address().port;
  const rDefZlib = await httpFetch(`http://127.0.0.1:${defPort}/zlib`, { timeoutMs: 3000, ssrfGuard: false });
  const rDefRaw = await httpFetch(`http://127.0.0.1:${defPort}/raw`, { timeoutMs: 3000, ssrfGuard: false });
  ok((await rDefZlib.text()) === "zlib-deflate-ok" && (await rDefRaw.text()) === "raw-deflate-ok", "1-byte initial chunk deflate (zlib & raw) decoded cleanly");

  // Premature close with gzip content-encoding must reject instead of hanging
  const badOrigin = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip", "content-length": "500" });
    res.write(Buffer.from([0x1f, 0x8b, 0x08, 0x00]));
    setTimeout(() => res.socket.destroy(), 20);
  });
  await new Promise((r) => badOrigin.listen(0, "127.0.0.1", r));
  let prematureErr = false;
  try {
    const rBad = await httpFetch(`http://127.0.0.1:${badOrigin.address().port}/`, { timeoutMs: 2000, ssrfGuard: false });
    await rBad.text();
  } catch { prematureErr = true; }
  ok(prematureErr, "premature upstream close during gzip rejects promptly");

  // Pre-aborted signal must reject cleanly without TDZ error or unhandled ClientRequest crash
  const preAborted = new AbortController();
  preAborted.abort(new Error("pre-aborted-reason"));
  const abortTargets = [
    httpFetch("https://example.com/", { proxy: "http://127.0.0.1:7897", signal: preAborted.signal }),
    httpFetch("http://example.com/", { proxy: "socks5://127.0.0.1:7897", signal: preAborted.signal }),
    connectHttpTunnel("http://127.0.0.1:7897", "example.com", 443, preAborted.signal),
    connectSocks5Tunnel("socks5://127.0.0.1:7897", "example.com", 443, preAborted.signal),
  ];
  const abortMsgs = await Promise.all(abortTargets.map((p) => p.then(() => "UNEXPECTED_OK", (e) => e.message)));
  await new Promise((r) => setTimeout(r, 50));
  ok(abortMsgs.every((m) => m === "pre-aborted-reason"), "pre-aborted signal rejects cleanly across HTTP/SOCKS5 tunnels without crashing");

  // Canceling response body stream must tear down upstream connection promptly
  let slowClosedAt = 0;
  let slowTimer = null;
  const slowOrigin = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.write("chunk-1\n");
    slowTimer = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) res.write("tick\n");
    }, 50);
    res.on("close", () => {
      slowClosedAt = Date.now();
      if (slowTimer) { clearInterval(slowTimer); slowTimer = null; }
    });
  });
  await new Promise((r) => slowOrigin.listen(0, "127.0.0.1", r));
  const cancelStart = Date.now();
  const rSlow = await httpFetch(`http://127.0.0.1:${slowOrigin.address().port}/slow`, { timeoutMs: 5000, ssrfGuard: false });
  await rSlow.body.cancel();
  await new Promise((r) => setTimeout(r, 80));
  ok(slowClosedAt > 0 && (slowClosedAt - cancelStart) < 500, "canceling response body tears down upstream connection promptly");
  if (slowTimer) clearInterval(slowTimer);

  // Async mid-flight abort during pending HTTP response must reject cleanly without crashing
  const hangOrigin = http.createServer((req, res) => {
    req.on("close", () => { try { res.destroy(); } catch {} });
  });
  await new Promise((r) => hangOrigin.listen(0, "127.0.0.1", r));
  const midAc = new AbortController();
  setTimeout(() => midAc.abort(new Error("async-mid-abort")), 20);
  const midAbortMsg = await httpFetch(`http://127.0.0.1:${hangOrigin.address().port}/hang`, { signal: midAc.signal, ssrfGuard: false })
    .then(() => "UNEXPECTED_OK", (e) => e.message);
  await new Promise((r) => setTimeout(r, 40));
  ok(midAbortMsg === "async-mid-abort", "async mid-flight abort rejects cleanly without crashing");

  origin.close(); httpProxy.close(); socks5.close(); stickySocks.close(); deflateServer.close(); badOrigin.close(); slowOrigin.close(); hangOrigin.close();
}

// T7 Protocol-level proxy detection & no-dead-7890 fallback
console.log("T7 protocol-level proxy detection & resolver fallback");
{
  const normalWeb = http.createServer((_req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("hello web"); });
  await new Promise((r) => normalWeb.listen(0, "127.0.0.1", r));
  const pWeb = await probeProxyPort(normalWeb.address().port, 300);
  ok(pWeb.open === false, "ordinary HTTP server (200 OK) NOT misidentified as proxy");

  const weirdHtmlConnect = net.createServer((s) => {
    s.once("data", () => s.end("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n<html>home</html>"));
  });
  await new Promise((r) => weirdHtmlConnect.listen(0, "127.0.0.1", r));
  const pWeird = await probeProxyPort(weirdHtmlConnect.address().port, 300);
  ok(pWeird.open === false, "server replying 200 text/html to CONNECT NOT misidentified as proxy");

  const fakeHttpProxy = http.createServer((_req, res) => { res.writeHead(502); res.end("bad gateway"); });
  fakeHttpProxy.on("connect", (_req, sock) => { sock.write("HTTP/1.1 200 Connection established\r\n\r\n"); sock.destroy(); });
  await new Promise((r) => fakeHttpProxy.listen(0, "127.0.0.1", r));
  const pHttp = await probeProxyPort(fakeHttpProxy.address().port, 300);
  ok(pHttp.open === true && pHttp.protocol === "http", "optimistic CONNECT proxy (200) detected accurately");

  const eagerFailProxy = net.createServer((s) => {
    s.once("data", () => s.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
  });
  await new Promise((r) => eagerFailProxy.listen(0, "127.0.0.1", r));
  const pEager = await probeProxyPort(eagerFailProxy.address().port, 300);
  ok(pEager.open === true && pEager.protocol === "http", "eager CONNECT proxy (502) detected accurately");

  const fakeSocks = net.createServer((s) => {
    s.once("data", () => s.write(Buffer.from([0x05, 0x00])));
  });
  await new Promise((r) => fakeSocks.listen(0, "127.0.0.1", r));
  const pSocks = await probeProxyPort(fakeSocks.address().port, 300);
  ok(pSocks.open === true && pSocks.protocol === "socks5" && pSocks.url.startsWith("socks5://"), "SOCKS5 proxy detected accurately");

  ok(normalizeProxyInput("socks5://user:p%40ss@127.0.0.1:10808") === "socks5://user:p%40ss@127.0.0.1:10808", "normalizeProxyInput keeps SOCKS5 creds");

  // Save/clear env vars temporarily to ensure resolver returns url=null when no proxy found
  const savedEnv = {};
  for (const k of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  const resolver = createProxyResolver({ configuredProxy: "", defaultProxyPort: 59999 });
  const det = await resolver.resolve(true);
  for (const [k, v] of Object.entries(savedEnv)) { if (v !== undefined) process.env[k] = v; }
  // On a dev box a real Clash might be listening on 7890/7897; assert either real open port found OR url===null (never a closed fallback port!)
  ok(det.openPorts.length > 0 ? det.url !== null : det.url === null && det.mode === "direct-fallback", "never returns a dead unlistening port");

  normalWeb.close(); weirdHtmlConnect.close(); fakeHttpProxy.close(); eagerFailProxy.close(); fakeSocks.close();
}

// T8 TUN / direct routing keeps international engines for English query
console.log("T8 TUN / direct routing retains international engines");
{
  const seen = [];
  const provider = makeSearchProvider({
    cfg: baseCfg,
    engines: ["bing", "baidu", "exa", "tavily", "ddg-lite"],
    maxResults: 5,
    proxy: null,
    fetchImpl: async (url) => {
      seen.push(String(url));
      if (String(url).includes("api.tavily.com")) return jsonRes({ results: [{ url: "https://tun.example/", title: "MCP spec", content: "ok" }] });
      return htmlRes("<html><body>empty</body></html>");
    },
  });
  const r = await provider.search({ query: "what is mcp protocol", maxResults: 3 });
  ok(r.sources.length === 1 && seen.some((u) => u.includes("www.bing.com")), "www.bing attempted even when proxy=null (TUN/direct compatible)");
  ok(seen.some((u) => u.includes("api.tavily.com")), "tavily reached via hedge");
}

// T9 SSRF guard
console.log("T9 SSRF guard (loopback, metadata, IPv6 tunnels, DNS rebinding, redirect, Fake-IP)");
{
  const fp = makeFetchProvider({ cfg: baseCfg, proxy: null, ssrfGuard: true });
  for (const bad of [
    "http://127.0.0.1:8080/secret",
    "http://169.254.169.254/latest/meta-data/",
    "http://localhost:3000/",
    "http://[::127.0.0.1]/",
    "http://[::ffff:0:127.0.0.1]/",
    "http://[::ffff:0:7f00:1]/",
    "http://[64:ff9b::127.0.0.1]/",
    "http://[2002:7f00:1::]/",
    "http://[100::1]/",
  ]) {
    let blocked = false;
    try { await fp.fetch({ url: bad }); } catch (e) { blocked = /SSRF blocked/i.test(e.message); }
    ok(blocked, `SSRF blocked ${bad}`);
  }
  ok(
    isPublicAddress("::127.0.0.1") === false
      && isPublicAddress("::7f00:1") === false
      && isPublicAddress("::ffff:0:7f00:1") === false
      && isPublicAddress("64:ff9b::127.0.0.1") === false
      && isPublicAddress("2002:7f00:1::") === false,
    "IPv4-embedded & SIIT IPv6 tunnels blocked",
  );
  ok(isPublicAddress("::ffff:1.1.1.1") === true && isPublicAddress("fc00::1") === false && isPublicAddress("2606:4700:4700::1111") === true, "IPv4-mapped public allowed, ULA blocked & public IPv6 allowed");
  ok(isPublicAddress("198.18.0.5") === true, "default Clash Fake-IP 198.18.0.0/15 permitted");
  ok(isPublicAddress("127.0.0.1", { allowedCidrs: ["127.0.0.0/8"] }) === false, "hard-blocked loopback cannot be bypassed by allowFakeIpCidrs");
  ok(isPublicAddress("::7f00:1", { allowedCidrs: ["::/96"] }) === false, "hard-blocked IPv4-compatible loopback cannot be bypassed");
  ok(isPublicAddress("::ffff:0:7f00:1", { allowedCidrs: ["::ffff:0:0:0/96"] }) === false, "hard-blocked SIIT loopback cannot be bypassed");

  let dnsBlocked = false;
  try {
    await assertPublicUrl("http://evil.nip.io/secret", { lookup: async () => [{ address: "127.0.0.1", family: 4 }] });
  } catch (e) { dnsBlocked = /SSRF blocked/i.test(e.message); }
  ok(dnsBlocked, "assertPublicUrl blocks domain resolving to private IP");

  for (const fqdn of [
    "http://metadata.google.internal./computeMetadata/v1/",
    "http://localhost./secret",
    "http://printer.local./admin",
  ]) {
    let dotBlocked = false;
    try {
      await assertPublicUrl(fqdn, {
        allowUnresolvedWhenProxied: true,
        lookup: async () => { throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }); },
      });
    } catch (e) { dotBlocked = /SSRF blocked/i.test(e.message); }
    ok(dotBlocked, `trailing-dot reserved FQDN blocked in proxy mode: ${fqdn}`);
  }

  // Real 302 redirect to 127.0.0.1 blocked BEFORE hop 2 reaches proxy
  const redirServer = http.createServer((_req, res) => { res.writeHead(302, { location: "http://127.0.0.1:80/secret" }); res.end(); });
  await new Promise((r) => redirServer.listen(0, "127.0.0.1", r));
  const redirPort = redirServer.address().port;
  let hop2Forwarded = false;
  const guardProxy = http.createServer((req, res) => {
    if (String(req.url).includes("127.0.0.1")) hop2Forwarded = true;
    const up = http.request({ host: "127.0.0.1", port: redirPort, path: "/", method: "GET" }, (ur) => {
      res.writeHead(ur.statusCode ?? 502, ur.headers);
      ur.pipe(res);
    });
    req.pipe(up);
  });
  await new Promise((r) => guardProxy.listen(0, "127.0.0.1", r));
  let redirBlocked = false;
  try {
    await httpFetch("http://public.test/redir", {
      proxy: `http://127.0.0.1:${guardProxy.address().port}`,
      ssrfGuard: true,
      ssrfLookup: async () => [{ address: "93.184.216.34", family: 4 }],
    });
  } catch (e) { redirBlocked = /SSRF blocked/i.test(e.message); }
  ok(redirBlocked && !hop2Forwarded, "302 redirect to 127.0.0.1 blocked before hitting proxy");
  redirServer.close(); guardProxy.close();
}

// T10 Fetch upgrades: Accept text/markdown, cache, PDF error, safe surrogate slice
console.log("T10 fetch markdown negotiation, cache, PDF error & UTF-16 safety");
{
  let hits = 0;
  let acceptHeader = "";
  const fp = makeFetchProvider({
    cfg: { ...baseCfg, fetchMaxChars: 500 },
    proxy: null,
    ssrfGuard: false,
    fetchImpl: async (_url, opts) => {
      hits++;
      acceptHeader = opts.headers.Accept || opts.headers.accept || "";
      if (String(_url).endsWith(".pdf")) return streamRes("%PDF-1.4", "application/pdf");
      return streamRes("# Hello Markdown\n\nClean body.", "text/markdown; charset=utf-8");
    },
  });
  const m1 = await fp.fetch({ url: "https://docs.example/guide?utm_source=x" });
  const m2 = await fp.fetch({ url: "https://docs.example/guide?utm_medium=y" });
  ok(acceptHeader.includes("text/markdown"), "Accept header negotiates text/markdown");
  ok(m1.body.kind === "text" && m1.body.content.startsWith("# Hello Markdown"), "text/markdown returned directly as text");
  ok(hits === 1 && m2.body.content === m1.body.content, "fetch cache hit across tracking-param variants");

  let pdfErr = "";
  try { await fp.fetch({ url: "https://docs.example/paper.pdf" }); } catch (e) { pdfErr = e.message; }
  ok(/application\/pdf/i.test(pdfErr), "PDF returns descriptive unsupported error");

  // Bodyless 403 without Content-Type on primary route must still fail over to fallback route
  let routeAttempt = 0;
  const fpFailover = makeFetchProvider({
    cfg: { ...baseCfg, fetchMaxChars: 500 },
    proxy: "http://alice:p4ss@127.0.0.1:7897",
    ssrfGuard: false,
    fetchImpl: async () => {
      routeAttempt++;
      if (routeAttempt === 1) return { ok: false, status: 403, url: "https://overseas.example/", headers: new Headers(), body: null };
      return streamRes("fallback direct ok", "text/plain");
    },
  });
  const fo = await fpFailover.fetch({ url: "https://overseas.example/" });
  ok(fo.body.content === "fallback direct ok", "bodyless 403 fails over instead of masking status with unsupported content-type");

  // Proxy password masked on errors
  const fpSecretErr = makeFetchProvider({
    cfg: baseCfg,
    proxy: "http://alice:supersecret99@127.0.0.1:7897",
    ssrfGuard: false,
    fetchImpl: async () => { throw new Error("connect failed via http://alice:supersecret99@127.0.0.1:7897"); },
  });
  let leakMsg = "";
  try { await fpSecretErr.fetch({ url: "https://overseas.example/err" }); } catch (e) { leakMsg = e.message; }
  ok(!leakMsg.includes("supersecret99") && leakMsg.includes("***@127.0.0.1:7897"), "proxy credentials never leak in fetch error");

  const withEmoji = "abc😀def";
  const sliced = safeSlice(withEmoji, 4); // index 4 lands right inside surrogate pair
  ok(sliced === "abc", "safeSlice avoids splitting emoji surrogate pair");
  ok(stripLoneSurrogates("ok\uD83Dbad") === "ok\uFFFDbad", "stripLoneSurrogates replaces unpaired surrogate");
  ok(redactSecrets("secret=mykey_secret_99", ["mykey_secret_99"]) === "secret=***", "redactSecrets masks explicit secrets list");
  ok(redactSecrets("Bearer abcdef123456", []) === "Bearer ***", "redactSecrets masks Bearer tokens");
  ok(maskProxyUrl("socks5://bob:sec@127.0.0.1:10808") === "socks5://***@127.0.0.1:10808", "maskProxyUrl hides proxy credentials");
}

// T11 Chinese search hygiene similarity
console.log("T11 Chinese search hygiene similarity");
{
  ok(querySimilarity("通义千问价格多少", "通义千问多少钱") >= 0.55, "Chinese near-duplicate queries detected");
  ok(querySimilarity("通义千问价格多少", "PostgreSQL 安装命令") < 0.55, "unrelated Chinese queries stay distinct");
  ok(stripTrackingParams("https://a.com/p?id=1&utm_source=x&fbclid=9") === "https://a.com/p?id=1", "stripTrackingParams keeps id");
}

// T12 Bridge routes: auth fence, masking, 413/400 validation, restore & sentinel preservation
console.log("T12 routes auth fence, masking, validation & restore");
{
  ok(checkBridgeAccess({ headers: { host: "localhost:3000", "sec-fetch-site": "cross-site" }, socket: { remoteAddress: "127.0.0.1" } }, undefined).status === 403, "cross-site blocked");
  ok(checkBridgeAccess({ headers: { host: "0.0.0.0:3000" }, socket: { remoteAddress: "192.168.1.55" } }, undefined).status === 403, "non-loopback rejected when auth unavailable");
  ok(checkBridgeAccess({ headers: { host: "example.com" }, socket: { remoteAddress: "192.168.1.55" } }, { admit: () => ({ rejection: 401 }) }).status === 401, "connection.admit rejection enforced");

  const routes = new Map();
  let savedConfig = { proxyUrl: "http://alice:p4ss@127.0.0.1:7897", autoTakeover: true };
  let restoredCalled = false;
  const mockHost = {
    fiber: { entry: { id: "dsh-smart-websearch" } },
    get: (k) => k === "configEditor" ? { edit: async (_e, fn) => { savedConfig = fn(savedConfig); } } : undefined,
    webServer: { register: ({ path, handler }) => { routes.set(path, handler); return () => routes.delete(path); } },
  };
  const { EventEmitter } = await import("node:events");
  const invokeRoute = (path, { method = "GET", headers = { host: "127.0.0.1:3000" }, body = "", remoteAddress = "127.0.0.1" } = {}) =>
    new Promise((resolve) => {
      const req = Object.assign(new EventEmitter(), { method, headers, socket: { remoteAddress }, destroy() {} });
      let status = 200;
      const res = {
        writeHead(s) { status = s; },
        end(data) { resolve({ status, body: data ? JSON.parse(String(data)) : null }); },
      };
      routes.get(path)(req, res);
      if (method === "POST") {
        if (body) req.emit("data", Buffer.from(body));
        req.emit("end");
      }
    });

  const dispose = mountSmartWebsearchRoutes(mockHost, {
    proxyResolver: { resolve: async () => ({ url: "http://alice:p4ss@127.0.0.1:7897", mode: "manual", source: "env:HTTPS_PROXY=http://alice:p4ss@127.0.0.1:7897" }), invalidate() {} },
    getConnection: () => ({ admit: () => ({ peer: "local" }) }),
    maskedProxySentinel: "http://***@127.0.0.1:7897",
    testEngine: async () => ({ engine: "bing-cn", ok: true, count: 1, ms: 10 }),
    restoreOfficialProviders: async () => { restoredCalled = true; savedConfig.autoTakeover = false; return { changed: true, fields: ["searchProvider"], autoTakeover: false }; },
    getSnapshot: () => ({ config: { proxyUrl: "http://***@127.0.0.1:7897", hasExaApiKey: true, hasTavilyApiKey: false }, engineStats: [], providerStatus: {} }),
  });

  const rStatus = await invokeRoute("/dsh-smart-websearch/status");
  ok(rStatus.status === 200 && !JSON.stringify(rStatus.body).includes("p4ss"), "/status masks proxy password");
  const rBadJson = await invokeRoute("/dsh-smart-websearch/config", { method: "POST", body: "{bad" });
  ok(rBadJson.status === 400, "invalid JSON returns HTTP 400");
  const rTooBig = await invokeRoute("/dsh-smart-websearch/config", { method: "POST", body: "x".repeat(70000) });
  ok(rTooBig.status === 413, "oversized body returns HTTP 413");
  const rSentinel = await invokeRoute("/dsh-smart-websearch/config", { method: "POST", body: JSON.stringify({ proxyUrl: "http://***@127.0.0.1:7897", fetchTimeoutMs: 15000 }) });
  ok(rSentinel.status === 200 && savedConfig.proxyUrl === "http://alice:p4ss@127.0.0.1:7897", "unchanged masked proxy sentinel preserves stored credentials");
  const rRestore = await invokeRoute("/dsh-smart-websearch/restore", { method: "POST", body: "{}" });
  ok(rRestore.status === 200 && restoredCalled && savedConfig.autoTakeover === false, "/restore resets providers and disables autoTakeover");

  // Client closing mid-body without 'end' rejects promptly with HTTP 400
  const rMidClose = await new Promise((resolve) => {
    const req = Object.assign(new EventEmitter(), { method: "POST", headers: { host: "127.0.0.1:3000" }, socket: { remoteAddress: "127.0.0.1" }, destroy() {} });
    let status = 200;
    const res = { writeHead(s) { status = s; }, end(data) { resolve({ status, body: data ? JSON.parse(String(data)) : null }); } };
    routes.get("/dsh-smart-websearch/config")(req, res);
    req.emit("data", Buffer.from("{\"fetchTimeoutMs\":"));
    req.emit("close");
  });
  ok(rMidClose.status === 400, "abrupt client close mid-body returns HTTP 400 promptly");

  // planProviderTakeover / planProviderRestore tests
  const mkWeb = (s, f) => ({ config: { searchProvider: { get: () => s }, fetchProvider: { get: () => f } } });
  const ids = { searchProviderId: "smart-websearch", fetchProviderId: "smart-webfetch" };
  const tFactory = planProviderTakeover(mkWeb("deepseek-official", "http"), ids);
  ok(tFactory.ops.length === 2, "factory defaults take over both search & fetch");
  const tOfficial1 = planProviderTakeover(mkWeb("deepseek-search-api", "deepseek-fetch-api"), ids);
  ok(tOfficial1.ops.length === 1 && tOfficial1.ops[0].path[0] === "fetchProvider", "official DeepSeek search toggle only takes over fetchProvider (round 1)");
  const tOfficial2 = planProviderTakeover(mkWeb("deepseek-search-api", "smart-webfetch"), ids);
  ok(tOfficial2.ops.length === 0, "second apply after fetch takeover does NOT hijack deepseek-search-api");
  const tThirdParty = planProviderTakeover(mkWeb("tavily", "http"), ids);
  ok(tThirdParty.ops.length === 1 && tThirdParty.ops[0].path[0] === "fetchProvider", "third-party search provider preserved while taking over factory fetch");
  const rPartial = planProviderRestore(mkWeb("deepseek-search-api", "smart-webfetch"), ids);
  ok(rPartial.fields.length === 1 && rPartial.fields[0] === "fetchProvider", "planProviderRestore only restores managed providers");

  dispose();
}

console.log(`\nALL ${passed} ASSERTIONS PASSED`);
