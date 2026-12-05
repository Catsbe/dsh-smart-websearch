/**
 * Offline tests for lib/extract.js (boilerplate pruning + SPA embedded-data extraction)
 * and its integration into smart-webfetch. Zero deps, no network:
 *   node test/extract.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractEmbeddedData, hasEmbeddedMarkers, pruneHtmlBoilerplate, visibleTextLength } from "../lib/extract.js";
import { makeFetchProvider } from "../lib/engines.js";

const here = path.dirname(fileURLToPath(import.meta.url));
let passed = 0;
function ok(name, fn) {
  fn();
  passed++;
  console.log(`  ok ${name}`);
}

const offers = { offers: [{ id: "a1", price: 5.14, store: "源头店" }, { id: "b2", price: 12.9, store: "分销店" }] };
const flightRow = `34:["$","$L39",null,${JSON.stringify({ productId: "gemini-pro-recharge", initialData: offers })}]`;
const flightChunk = JSON.stringify(`1:"$Sreact.fragment"\n${flightRow}\n`);
const nextShell = `<!DOCTYPE html><html><head><title>Shop</title></head><body><div id="__next"></div>`
  + `<script>self.__next_f.push([1,${flightChunk}])</script>`
  + `<script type="application/ld+json">${JSON.stringify({ "@type": "Product", name: "Gemini Pro" })}</script>`
  + `<nav>首页 登录 注册 帮助 关于 联系 条款 隐私 导航 菜单 搜索 购物车 用户 中心 退出 设置 消息 通知 收藏 历史 订单 支付 客服 反馈</nav>`
  + `<!-- ${"x".repeat(6000)} -->`
  + `</body></html>`;

console.log("extract.js unit tests");
ok("markers + visible text", () => {
  assert.equal(hasEmbeddedMarkers(nextShell), true);
  assert.equal(hasEmbeddedMarkers("<html><body>plain article text</body></html>"), false);
  assert.ok(visibleTextLength(nextShell) < 3000);
});

ok("next-flight + JSON-LD recovery", () => {
  const ex = extractEmbeddedData(nextShell);
  assert.equal(ex.found, true);
  assert.ok(ex.text.includes('"price":5.14'), "offer price recovered");
  assert.ok(ex.text.includes("JSON-LD"), "JSON-LD labeled");
  assert.ok(ex.text.includes("next-flight:34"), "flight row labeled");
  assert.ok(ex.blockCount >= 2);
});

ok("__NEXT_DATA__ recovery", () => {
  const html = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: offers } })}</script></body></html>`;
  const ex = extractEmbeddedData(html);
  assert.equal(ex.found, true);
  assert.ok(ex.text.includes("__NEXT_DATA__"));
  assert.ok(ex.text.includes('"price":12.9'));
});

ok("__INITIAL_STATE__ assignment recovery", () => {
  const html = `<html><body><script>window.__INITIAL_STATE__ = ${JSON.stringify({ cart: offers, nested: { s: 'a{b}c"d' } })};</script></body></html>`;
  const ex = extractEmbeddedData(html);
  assert.equal(ex.found, true);
  assert.ok(ex.text.includes('"price":5.14'));
});

ok("empty shell -> found=false", () => {
  const html = "<html><head><script src='/app.js'></script></head><body><div id='root'></div></body></html>";
  const ex = extractEmbeddedData(html);
  assert.equal(ex.found, false);
  assert.equal(ex.text, "");
});

ok("budget: high-signal business block beats larger i18n/SVG noise", () => {
  const noisy = { translations: { en: "x".repeat(3000) }, routes: ["a", "b"], svg: { d: "M10 10 ".repeat(60) } };
  const biz = { products: [{ name: "Pro Plan", price: 19.9, description: "Full access" }] };
  const html = `<html><body>
    <script type="application/json">${JSON.stringify(noisy)}</script>
    <script type="application/json">${JSON.stringify(biz)}</script>
  </body></html>`;
  const ex = extractEmbeddedData(html, { maxChars: 240 });
  assert.equal(ex.found, true);
  assert.ok(ex.text.includes("Pro Plan") && ex.text.includes("19.9"), "business block prioritized over noisy metadata");
});

ok("SPA truncation avoids splitting emoji surrogate pair", () => {
  const bigBiz = { items: [{ title: "A".repeat(260) + "😀" + "B".repeat(200) }] };
  const html = `<html><body><script type="application/json">${JSON.stringify(bigBiz)}</script></body></html>`;
  const ex = extractEmbeddedData(html, { maxChars: 330 });
  assert.equal(ex.found, true);
  assert.ok(!/[\uD800-\uDFFF]/.test(ex.text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "")), "no lone UTF-16 surrogates");
});

ok("api hints", () => {
  const html = `<html><body><script>fetch("/api/v1/offers?x=1");var u="/api/v2/prices";</script></body></html>`;
  const ex = extractEmbeddedData(html);
  assert.ok(ex.apiHints.includes("/api/v1/offers?x=1"));
  assert.ok(ex.apiHints.includes("/api/v2/prices"));
});

ok("dedup identical blocks", () => {
  const dup = `<html><body><script type="application/json">${JSON.stringify(offers)}</script><script type="application/json">${JSON.stringify(offers)}</script></body></html>`;
  const ex = extractEmbeddedData(dup);
  assert.equal(ex.blockCount, 1);
});

/* ── body-first extraction for SPA state dumps (signal vs noise) ── */
const tcBody = "# 深入理解 Serverless 架构\n\n"
  + "Serverless 让开发者专注于业务逻辑，基础设施由云厂商托管，BODYMARKER 段落。\n".repeat(60)
  + "\n## 核心结论\n\nBODYMARKER_END 正文结束标记。";
const tcNavList = Array.from({ length: 40 }, (_, i) => ({
  id: i,
  name: `导航菜单项${i}`,
  url: `/nav/${i}`,
  subMenu: [{ name: `子菜单${i}`, url: `/nav/${i}/sub` }],
}));
const tcNextData = {
  props: {
    pageProps: {
      navList: tcNavList,
      "activity-popup": { title: "限时活动", desc: "ACTIVITYNOISE 立即领取代金券" },
      "header-advertisement": { text: "ADVERTNOISE 腾讯云广告位" },
      textLink: [{ name: "百科词条", url: "https://baike.example/word" }],
      tdk: { title: "SEO标题", description: "SEO描述 TDKMETA", keywords: "SEO关键词" },
      session: { uid: "u123", sid: "SESSIONNOISE" },
      buildId: "BUILDIDNOISE",
      assetPrefix: "https://cdn.example",
      gssp: true,
      fallback: {
        '#url:"/api/article/detail?id=2775299"': {
          articleInfo: {
            title: "深入理解 Serverless 架构",
            content: tcBody,
            author: { nickname: "云原生作者" },
            publishTime: "2026-11-20 10:00:00",
          },
        },
      },
    },
  },
  page: "/developer/article/[id]",
  query: { id: "2775299" },
  buildId: "BUILDIDNOISE",
  __N_SSP: true,
};
const tcHtml = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(tcNextData)}</script></body></html>`;

ok("A: __NEXT_DATA__ body-first keeps body, drops nav/ad/SEO/session/build noise", () => {
  const ex = extractEmbeddedData(tcHtml);
  assert.equal(ex.found, true);
  assert.ok(ex.text.includes("BODYMARKER_END"), "body tail recovered");
  assert.ok(ex.text.includes("Serverless 让开发者专注于业务逻辑"), "body paragraph recovered");
  assert.ok(ex.text.includes("2026-11-20"), "short high-signal publish time kept");
  assert.ok(ex.text.includes("云原生作者"), "short high-signal author nickname kept");
  for (const noise of ["导航菜单项", "ACTIVITYNOISE", "ADVERTNOISE", "TDKMETA", "SESSIONNOISE", "BUILDIDNOISE", "navList"]) {
    assert.ok(!ex.text.includes(noise), `noise dropped: ${noise}`);
  }
  const full = JSON.stringify(tcNextData).length;
  assert.ok(ex.text.length < full * 0.6, `output ${ex.text.length} chars < 60% of ${full} chars of state JSON`);
});

ok("B: no body candidate -> noise stripped but still found=true", () => {
  const noBody = {
    props: {
      pageProps: {
        navList: tcNavList,
        "activity-popup": { text: "ACTIVITYNOISE2 活动弹窗" },
        "header-advertisement": { text: "ADVERTNOISE2 广告位" },
        textLink: [{ name: "百科词条2", url: "https://baike.example/word2" }],
        tdk: { title: "SEO标题2", description: "SEO描述2" },
        session: { sid: "SESSIONNOISE2" },
        buildId: "BUILDIDNOISE2",
        query: { id: "1" },
        fallback: { x: { note: "FALLBACKNOISE" } },
        pageInfo: { total: 12, pageSize: 20 },
      },
    },
    page: "/list",
    __N_SSP: true,
  };
  const html = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(noBody)}</script></body></html>`;
  const ex = extractEmbeddedData(html);
  assert.equal(ex.found, true, "noise filtering must not turn the block into 'no data'");
  assert.ok(ex.text.includes("__NEXT_DATA__"));
  assert.ok(ex.text.includes('"total":12'), "short real fields survive");
  for (const noise of ["导航菜单项", "ACTIVITYNOISE2", "ADVERTNOISE2", "SESSIONNOISE2", "BUILDIDNOISE2", "FALLBACKNOISE"]) {
    assert.ok(!ex.text.includes(noise), `noise dropped: ${noise}`);
  }
});

ok("C: over-long body truncated by maxChars without lone surrogates", () => {
  const emojiBody = "😀".repeat(800) + "正文段落🧪内容。".repeat(40);
  const data = { props: { pageProps: { articleInfo: { title: "Emoji 正文", content: emojiBody, publishTime: "2026-12-01" } } } };
  const html = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script></body></html>`;
  for (const maxChars of [280, 301, 302, 303, 400]) {
    const ex = extractEmbeddedData(html, { maxChars });
    assert.equal(ex.found, true);
    assert.ok(ex.text.includes("truncated"), `body truncated at maxChars=${maxChars}`);
    assert.ok(ex.text.includes("😀"), `body head kept at maxChars=${maxChars}`);
    assert.ok(!/[\uD800-\uDFFF]/.test(ex.text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "")), `no lone UTF-16 surrogates at maxChars=${maxChars}`);
  }
});

ok("pruneHtmlBoilerplate strips script/style/data:URI & keeps nested <article> + <title>", () => {
  const innerArticle = `<article><p>内部嵌套推荐卡片内容，也应当完整保留。</p></article>`;
  const bodyParagraph = "<p>这是核心技术文档的正文段落内容，详细讲解了配置与架构原理。</p>".repeat(25);
  const bigCss = `<style>${".cls{color:red}".repeat(400)}</style>`;
  const bigJs = `<script>console.log(${JSON.stringify("x".repeat(3000))})</script>`;
  const bigImg = `<img src="data:image/png;base64,${"A".repeat(1200)}">`;
  const doc = `<!DOCTYPE html><html><head><title>核心架构指南</title>${bigCss}${bigJs}</head>`
    + `<body><header><nav>首页 文档 登录</nav></header><aside>侧栏广告</aside>`
    + `<article><h1>核心架构指南</h1>${bodyParagraph}${innerArticle}<p>NESTED_TAIL_MARKER 末尾总结段落。</p></article>`
    + `${bigImg}<footer>版权声明</footer></body></html>`;

  const pruned = pruneHtmlBoilerplate(doc);
  assert.ok(pruned.length < doc.length * 0.6, "size dramatically reduced");
  assert.ok(!pruned.includes("<style>"), "style stripped");
  assert.ok(!pruned.includes("<script>"), "script stripped");
  assert.ok(!pruned.includes("AAAA".repeat(200)), "long data URI stripped");
  assert.ok(pruned.includes("<title>核心架构指南</title>"), "title preserved");
  assert.ok(pruned.includes("NESTED_TAIL_MARKER"), "nested <article> did NOT cause premature truncation");
});

/* ── provider integration (injected fetchImpl, no network) ── */
console.log("smart-webfetch integration");
const cfg = {
  fetchTimeoutMs: 5000,
  fetchMaxBytes: 5000000,
  fetchMaxChars: 100000,
  fetchCacheTtlMs: 0,
  spaExtraction: true,
  spaMaxChars: 40000,
  boilerplatePruning: true,
};

{
  const provider = makeFetchProvider({
    cfg,
    proxy: null,
    ssrfGuard: false,
    fetchImpl: async () => new Response(nextShell, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
  });
  const r1 = await provider.fetch({ url: "https://example.com/product" });
  assert.equal(r1.body.kind, "text");
  assert.ok(r1.body.content.includes('"price":5.14'));
  assert.ok(r1.body.content.includes("JavaScript-rendered"));
  passed++; console.log("  ok shell page -> extracted text body");

  const off = makeFetchProvider({
    cfg: { ...cfg, spaExtraction: false },
    proxy: null,
    ssrfGuard: false,
    fetchImpl: async () => new Response(nextShell, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
  });
  const r2 = await off.fetch({ url: "https://example.com/product" });
  assert.equal(r2.body.kind, "html");
  assert.ok(!r2.body.content.includes("recovered its embedded JSON"));
  passed++; console.log("  ok spaExtraction=false keeps raw html");

  const article = "<html><body>" + "<p>这是一篇正常的长文章，包含大量可见文本。</p>".repeat(200) + "</body></html>";
  const p3 = makeFetchProvider({
    cfg,
    proxy: null,
    ssrfGuard: false,
    fetchImpl: async () => new Response(article, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
  });
  const r3 = await p3.fetch({ url: "https://example.com/article" });
  assert.equal(r3.body.kind, "html");
  assert.ok(r3.body.content.includes("正常的长文章"));
  passed++; console.log("  ok normal article untouched");

  const p4 = makeFetchProvider({
    cfg,
    proxy: null,
    ssrfGuard: false,
    fetchImpl: async () => new Response(JSON.stringify(offers), { status: 200, headers: { "content-type": "application/json" } }),
  });
  const r4 = await p4.fetch({ url: "https://example.com/api/offers" });
  assert.equal(r4.body.kind, "text");
  assert.ok(r4.body.content.includes('"price":5.14'));
  passed++; console.log("  ok json passthrough");

  const p5 = makeFetchProvider({
    cfg,
    proxy: null,
    ssrfGuard: false,
    fetchImpl: async () => new Response(nextShell, { status: 404, headers: { "content-type": "text/html; charset=utf-8" } }),
  });
  const r5 = await p5.fetch({ url: "https://example.com/missing" });
  assert.equal(r5.statusCode, 404);
  assert.equal(r5.body.kind, "html");
  assert.ok(!r5.body.content.includes("recovered its embedded JSON"), "404 shell must not be extracted");
  passed++; console.log("  ok 404 shell skips extraction (status gate)");
}

/* ── real-world fixtures (optional) ── */
const ws = path.resolve(here, "..", "..");
for (const name of ["priceai_gemini-pro-recharge.html", "priceai_gemini-pro-year.html"]) {
  const f = path.join(ws, name);
  if (!fs.existsSync(f)) { console.log(`skip real fixture ${name} (not present)`); continue; }
  const html = fs.readFileSync(f, "utf8");
  const ex = extractEmbeddedData(html);
  assert.equal(ex.found, true, `${name}: embedded data found`);
  assert.ok(/"price"\s*:\s*\d/.test(ex.text), `${name}: prices recovered`);
  assert.ok(ex.text.includes("offers"), `${name}: offers recovered`);
  passed++;
  console.log(`  ok real fixture ${name}: ${ex.blockCount} blocks, ${ex.text.length} chars, prices recovered`);
}

console.log(`\n${passed} assertions passed`);
