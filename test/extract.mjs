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
const navNoise = (count, tag = "") => Array.from({ length: count }, (_, i) => ({
  id: i,
  name: `导航菜单项${i}${tag}`,
  url: `/nav/${i}`,
  subMenu: [{ name: `子菜单${i}`, url: `/nav/${i}/sub` }],
}));
/** Not blacklisted and free of content/struct keys — realistic non-noise bulk data. */
const commentNoise = (count, tag = "") => Array.from({ length: count }, (_, i) => ({
  id: i,
  user: `用户${i}${tag}`,
  createdAt: `2026-12-0${(i % 9) + 1}`,
  likeCount: i * 3,
  floor: i + 1,
}));
const nextShellOf = (state) => `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(state)}</script></body></html>`;

/* A — real Tencent shape: `articleInfo.content` is a block array, the prose lives in `articleInfo.plain`. */
const tcCodeBlock = "class Person:\n  def __init__(self, fname, lname):\n    self.firstname = fname\n    self.lastname = lname\n\n  def printname(self):\n    print(self.firstname, self.lastname)\n"
  + "# CODEBLOCK_ONLY_TOKEN 这段文本只出现在块数组里，绝不应出现在输出中\n"
  + "x = 1\n".repeat(60);
const tcPlain = "# Python 极速入门\n\n"
  + "Python 语法简洁，强制缩进，缩进可以使用任意数量的空格。PLAIN_KEY_SENTENCE 这是正文关键句。\n".repeat(30)
  + "\n## 总结\n\nPLAIN_TAIL_MARKER 正文结束。";
const tcNextData = {
  props: {
    pageProps: {
      navList: navNoise(80),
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
            title: "Python 极速入门",
            content: { blocks: [{ key: "b1", type: "code-block", text: tcCodeBlock }], entityMap: {} },
            plain: tcPlain,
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
const tcHtml = nextShellOf(tcNextData);

ok("A: real shape (block-array content + plain) -> plain body kept, code block & noise dropped", () => {
  const ex = extractEmbeddedData(tcHtml);
  assert.equal(ex.found, true);
  assert.ok(ex.text.includes("body-first"), "body-first path taken");
  assert.ok(ex.text.includes("PLAIN_KEY_SENTENCE"), "plain body recovered");
  assert.ok(ex.text.includes("PLAIN_TAIL_MARKER"), "plain tail recovered");
  assert.ok(ex.text.includes("2026-11-20"), "short high-signal publish time kept");
  assert.ok(ex.text.includes("云原生作者"), "short high-signal author nickname kept");
  assert.ok(!ex.text.includes("CODEBLOCK_ONLY_TOKEN"), "text that only exists in content.blocks is not emitted");
  for (const noise of ["导航菜单项", "ACTIVITYNOISE", "ADVERTNOISE", "TDKMETA", "SESSIONNOISE", "BUILDIDNOISE"]) {
    assert.ok(!ex.text.includes(noise), `noise dropped: ${noise}`);
  }
  const full = JSON.stringify(tcNextData).length;
  assert.ok(ex.text.length < full * 0.6, `output ${ex.text.length} chars < 60% of ${full} chars of state JSON`);
});

ok("A2: >100k state JSON with a 797-char candidate -> 5% gate rejects body-first, plain survives", () => {
  const a2Plain = ("A2_PLAIN_KEY_SENTENCE " + "这是降级路径下仍然必须保留的正文关键句。".repeat(36)).padEnd(797, "。");
  assert.equal(a2Plain.length, 797, "fixture candidate is exactly 797 chars");
  const a2 = {
    props: {
      pageProps: {
        navList: navNoise(1000, "A2"),
        // Not blacklisted: keeps the denoised JSON above the 5% "empty shell" safety net.
        commentList: commentNoise(80, "A2"),
        fallback: {
          '#url:"/api/article/detail?id=2"': {
            articleInfo: {
              title: "A2 标题",
              content: { blocks: [{ text: "A2_BLOCK_TEXT ".repeat(20) }] },
              plain: a2Plain,
            },
          },
        },
      },
    },
  };
  const full = JSON.stringify(a2).length;
  assert.ok(full > 100000, `state JSON is >100k (${full})`);
  const ex = extractEmbeddedData(nextShellOf(a2));
  assert.equal(ex.found, true);
  assert.ok(!ex.text.includes("body-first"), "797 / >100k = <1% must not enable body-first");
  assert.ok(ex.text.includes("A2_PLAIN_KEY_SENTENCE"), "plain body still present in the denoised JSON");
  assert.ok(ex.text.includes('"plain"'), "plain field survives the fallback path");
  assert.ok(!ex.text.includes("导航菜单项"), "denoised path taken (5% safety net not triggered)");
});

ok("A3: 800-char advertisement under header-advertisement cannot beat the real body", () => {
  const a3Body = ("A3_BODY_KEY_SENTENCE " + "这是真正的正文内容，用来验证广告不会击败正文。".repeat(10)).padEnd(300, "。");
  const a3Ad = ("A3_AD_NOISE_TOKEN " + "立即领取腾讯云代金券，限时活动不容错过。".repeat(30)).padEnd(800, "！");
  const a3 = {
    props: {
      pageProps: {
        navList: navNoise(80, "A3"),
        commentList: commentNoise(60, "A3"),
        // `adCopy` (not a content key): under the pruning rule a content-key string inside a noise
        // subtree is deliberately kept, so an ad stored under `content` would survive denoising.
        // "ad copy under a content key cannot become the body" is covered by test K.
        "header-advertisement": { adCopy: a3Ad },
        fallback: { '#url:"/api/article/detail?id=3"': { articleInfo: { title: "A3 标题", plain: a3Body } } },
      },
    },
  };
  const ex = extractEmbeddedData(nextShellOf(a3));
  assert.equal(ex.found, true);
  assert.ok(ex.text.includes("A3_BODY_KEY_SENTENCE"), "real body present");
  assert.ok(!ex.text.includes("A3_AD_NOISE_TOKEN"), "advertisement never emitted");
  assert.ok(!ex.text.includes("body-first"), "300 chars of a >8k state JSON is below the 5% gate");
});

ok("A4: 3k base64 data URI under `data` cannot beat the real body", () => {
  const a4Base64 = "data:image/png;base64," + "A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6".repeat(90);
  const a4Body = ("A4_BODY_KEY_SENTENCE " + "这是真正的正文，用来验证 base64 垃圾不会击败正文。".repeat(20)).padEnd(600, "。");
  const a4Ad = ("A4_AD_NOISE_TOKEN " + "立即领取腾讯云代金券，限时活动不容错过。".repeat(30)).padEnd(800, "！");
  const a4 = {
    props: {
      pageProps: {
        navList: navNoise(45, "A4"),
        "header-advertisement": { content: a4Ad },
        data: { content: a4Base64, raw: a4Base64, kind: "cover" },
        fallback: { '#url:"/api/article/detail?id=4"': { articleInfo: { title: "A4 标题", plain: a4Body, publishTime: "2026-12-02" } } },
      },
    },
  };
  const ex = extractEmbeddedData(nextShellOf(a4));
  assert.equal(ex.found, true);
  assert.ok(ex.text.includes("body-first"), "body-first path taken");
  assert.ok(ex.text.includes("A4_BODY_KEY_SENTENCE"), "real body chosen over the base64 payload");
  assert.ok(!ex.text.includes("A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6"), "base64 payload not emitted");
  assert.ok(!ex.text.includes("A4_AD_NOISE_TOKEN"), "advertisement not chosen");
});

ok("B: no body candidate -> noise stripped but still found=true", () => {
  const noBody = {
    props: {
      pageProps: {
        navList: navNoise(12, "B"),
        // Non-content field names: under the pruning rule a content-key string inside a noise
        // subtree is deliberately preserved (that is how a buried body survives).
        "activity-popup": { slogan: "ACTIVITYNOISE2 活动弹窗" },
        "header-advertisement": { adCopy: "ADVERTNOISE2 广告位" },
        textLink: [{ name: "百科词条2", url: "https://baike.example/word2" }],
        tdk: { title: "SEO标题2", description: "SEO描述2" },
        session: { sid: "SESSIONNOISE2" },
        buildId: "BUILDIDNOISE2",
        query: { id: "1" },
        // Non-noise bulk keeps the denoised JSON above the 5% "empty shell" safety net.
        commentList: commentNoise(20, "B"),
        pageInfo: { total: 12, pageSize: 20 },
      },
    },
    page: "/list",
    __N_SSP: true,
  };
  const ex = extractEmbeddedData(nextShellOf(noBody));
  assert.equal(ex.found, true, "noise filtering must not turn the block into 'no data'");
  assert.ok(ex.text.includes("__NEXT_DATA__"));
  assert.ok(ex.text.includes('"total":12'), "short real fields survive");
  for (const noise of ["导航菜单项", "ACTIVITYNOISE2", "ADVERTNOISE2", "SESSIONNOISE2", "BUILDIDNOISE2"]) {
    assert.ok(!ex.text.includes(noise), `noise dropped: ${noise}`);
  }
});

ok("C: over-long body truncated by maxChars without lone surrogates", () => {
  const emojiBody = "😀".repeat(800) + "正文段落🧪内容。".repeat(40);
  const data = {
    props: {
      pageProps: {
        navList: navNoise(80, "C"),
        fallback: { '#url:"/api/article/detail?id=9"': { articleInfo: { title: "Emoji 正文", plain: emojiBody, publishTime: "2026-12-01" } } },
      },
    },
  };
  const html = nextShellOf(data);
  for (const maxChars of [280, 301, 302, 303, 400]) {
    const ex = extractEmbeddedData(html, { maxChars });
    assert.equal(ex.found, true);
    assert.ok(ex.text.includes("body-first"), `body-first path taken at maxChars=${maxChars}`);
    assert.ok(ex.text.includes("truncated"), `body truncated at maxChars=${maxChars}`);
    assert.ok(ex.text.includes("😀"), `body head kept at maxChars=${maxChars}`);
    assert.ok(!/[\uD800-\uDFFF]/.test(ex.text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "")), `no lone UTF-16 surrogates at maxChars=${maxChars}`);
  }
});

ok("D: small state JSON keeps price/offers/specs instead of body-first", () => {
  const d = {
    props: {
      pageProps: {
        product: {
          title: "Pro Plan",
          description: ("D_DESCRIPTION " + "这是一段四百字符左右的商品描述。".repeat(18)).padEnd(400, "。"),
          price: 99,
          offers: [{ id: "o1", price: 99, store: "源头店" }],
          specs: { cpu: "4 核", ram: "8 GB", disk: "100 GB SSD" },
          tags: ["cloud", "pro"],
        },
      },
    },
  };
  const full = JSON.stringify(d).length;
  assert.ok(full < 8000, `state JSON is small (${full})`);
  const ex = extractEmbeddedData(nextShellOf(d));
  assert.equal(ex.found, true);
  assert.ok(!ex.text.includes("body-first"), "a <8k state JSON must not trigger body-first");
  assert.ok(ex.text.includes('"price":99'), "price kept");
  assert.ok(ex.text.includes("offers"), "offers kept");
  assert.ok(ex.text.includes("specs"), "specs kept");
});

ok("E: no body candidate -> price/offers under pageProps.fallback survive", () => {
  const e = {
    props: {
      pageProps: {
        navList: navNoise(10, "E"),
        fallback: { '#url:"/api/product?id=7"': { product: { name: "E 商品", price: 12, offers: [{ id: "e1", price: 12 }] } } },
      },
    },
    page: "/p",
    buildId: "E_BUILD",
  };
  const ex = extractEmbeddedData(nextShellOf(e));
  assert.equal(ex.found, true);
  assert.ok(!ex.text.includes("body-first"), "no >=200-char candidate -> no body-first");
  assert.ok(ex.text.includes('"price":12'), "price under fallback kept");
  assert.ok(ex.text.includes("offers"), "offers under fallback kept");
});

ok("F: non-state block (JSON-LD) is never noise-stripped", () => {
  const ld = {
    "@context": "https://schema.org",
    "@type": "Product",
    name: "F Product",
    link: "https://example.com/f",
    meta: { title: "F meta" },
    page: { id: 3 },
    platform: "web",
    env: "prod",
    session: { sid: "F_SESSION_TOKEN" },
    query: { q: "f" },
    fallback: { cached: true },
  };
  const html = `<html><body><script type="application/ld+json">${JSON.stringify(ld)}</script></body></html>`;
  const ex = extractEmbeddedData(html);
  assert.equal(ex.found, true);
  assert.ok(!ex.text.includes("body-first"), "JSON-LD is not a state block");
  for (const key of ["link", "meta", "page", "platform", "env", "session", "query", "fallback"]) {
    assert.ok(ex.text.includes(`"${key}"`), `JSON-LD field kept: ${key}`);
  }
  assert.ok(ex.text.includes("F_SESSION_TOKEN"), "JSON-LD subtree values kept");
  assert.ok(ex.text.includes("https://example.com/f"), "JSON-LD link value kept");
});

ok("G: body-first keeps price/offers/specs via the structured-data appendix", () => {
  const gBody = ("G_BODY_KEY_SENTENCE " + "这是正文内容，用来验证结构化数据附录仍然保留短字段。".repeat(20)).padEnd(900, "。");
  const g = {
    props: {
      pageProps: {
        navList: navNoise(80, "G"),
        fallback: {
          '#url:"/api/product?id=11"': {
            articleInfo: { title: "G 标题", plain: gBody },
            product: { price: 99, offers: [{ id: "g1", price: 99 }], specs: { cpu: "4 核", ram: "8 GB" } },
          },
        },
      },
    },
  };
  const ex = extractEmbeddedData(nextShellOf(g));
  assert.equal(ex.found, true);
  assert.ok(ex.text.includes("body-first"), "body-first path taken");
  assert.ok(ex.text.includes("G_BODY_KEY_SENTENCE"), "body recovered");
  assert.ok(ex.text.includes("structured data (strings >200 chars omitted)"), "appendix header present");
  assert.ok(ex.text.includes('"price":99'), "price survives in the appendix");
  assert.ok(ex.text.includes("offers"), "offers survives in the appendix");
  assert.ok(ex.text.includes("specs"), "specs survives in the appendix");
  assert.ok(!ex.text.includes("导航菜单项"), "noise still stripped from the appendix");
});

ok("H: structured data under generic noise keys (page / meta) survives denoising", () => {
  const h = {
    props: {
      pageProps: {
        navList: navNoise(20, "H"),
        // `adCopy` (not a content key) so this stays a "pure noise" subtree under the pruning rule.
        "header-advertisement": { adCopy: "H_AD_NOISE_TOKEN 广告位" },
        page: { title: "T", price: 42.5, offers: [{ id: "p1", price: 42.5 }], specs: { cpu: "8 核" } },
        meta: { price: 42.5, offers: [{ id: "m1", price: 42.5 }], specs: { cpu: "8 核" } },
      },
    },
  };
  const ex = extractEmbeddedData(nextShellOf(h));
  assert.equal(ex.found, true);
  assert.ok(!ex.text.includes("body-first"), "small state JSON -> no body-first");
  assert.ok(ex.text.includes('"price":42.5'), "price under page/meta kept");
  assert.ok(ex.text.includes("offers"), "offers under page/meta kept");
  assert.ok(ex.text.includes("specs"), "specs under page/meta kept");
  assert.ok(ex.text.includes("8 核"), "specs value kept");
  assert.ok(!ex.text.includes("导航菜单项"), "pure noise subtree (navList) still stripped");
  assert.ok(!ex.text.includes("H_AD_NOISE_TOKEN"), "pure noise subtree (header-advertisement) still stripped");
});

ok("I: body-first appendix extracts price/offers/specs by key, not by prefix", () => {
  const iBody = ("I_BODY_KEY_SENTENCE " + "这是正文内容，用来验证按键抽取的附录不受前置数据影响。".repeat(20)).padEnd(900, "。");
  const i = {
    props: {
      pageProps: {
        navList: navNoise(80, "I"),
        // Not blacklisted and placed BEFORE the price data: a prefix-sliced appendix would lose it.
        commentList: commentNoise(60, "I"),
        // Body lives under a non-noise key so body-first can still trigger (findBestContent now
        // strictly skips noise subtrees; a body buried under one is covered by L1 / L2).
        fallback: {
          '#url:"/api/product?id=21"': {
            articleInfo: { title: "I 标题", plain: iBody },
            product: { price: 99, offers: [{ id: "x1", price: 99 }], specs: { cpu: "4 核" } },
          },
        },
      },
    },
  };
  const full = JSON.stringify(i).length;
  assert.ok(full >= 8000, `state JSON is >=8k (${full})`);
  for (const maxChars of [40000, 12000]) {
    const ex = extractEmbeddedData(nextShellOf(i), { maxChars });
    assert.equal(ex.found, true);
    assert.ok(ex.text.includes("body-first"), `body-first path taken (maxChars=${maxChars})`);
    assert.ok(ex.text.includes("I_BODY_KEY_SENTENCE"), `body recovered (maxChars=${maxChars})`);
    assert.ok(ex.text.includes("structured data (strings >200 chars omitted)"), `appendix header (maxChars=${maxChars})`);
    assert.ok(ex.text.includes('"price":99'), `price in appendix (maxChars=${maxChars})`);
    assert.ok(ex.text.includes("offers"), `offers in appendix (maxChars=${maxChars})`);
    assert.ok(ex.text.includes("specs"), `specs in appendix (maxChars=${maxChars})`);
    assert.ok(ex.text.includes("4 核"), `specs value in appendix (maxChars=${maxChars})`);
    assert.ok(!ex.text.includes("导航菜单项"), `noise still stripped (maxChars=${maxChars})`);
  }
});

ok("J: denoising that would leave <5% of the state JSON falls back to the raw JSON", () => {
  const j = {
    props: {
      pageProps: {
        // Pure-noise bulk sized so the raw JSON still fits the 40000 budget while the denoised
        // JSON stays far below 5% of it (which is what makes the safety net fire).
        navList: navNoise(280, "J"),
        "header-advertisement": { content: "J_AD_NOISE_TOKEN " + "广告文案".repeat(20) },
        tdk: { description: "J_TDK_NOISE_TOKEN " + "描述".repeat(20) },
        session: { token: "J_SESSION_NOISE_TOKEN " + "会话".repeat(20) },
      },
    },
  };
  const ex = extractEmbeddedData(nextShellOf(j), { maxChars: 40000 });
  assert.equal(ex.found, true);
  assert.ok(!ex.text.includes("body-first"), "no body-first");
  assert.ok(ex.text.includes("导航菜单项"), "raw JSON kept instead of an empty shell");
  assert.ok(ex.text.includes("J_AD_NOISE_TOKEN"), "ad subtree kept because denoising would gut the block");
});

ok("K: advertisement carrying product/offers can never become the body", () => {
  const kBody = ("K_BODY_KEY_SENTENCE " + "这是真正的正文内容，用来验证广告文案不会冒充正文。".repeat(20)).padEnd(900, "。");
  const kAd = ("K_AD_COPY_TOKEN " + "立即领取腾讯云代金券，限时活动不容错过。".repeat(60)).padEnd(2400, "！");
  const k = {
    props: {
      pageProps: {
        navList: navNoise(40, "K"),
        commentList: commentNoise(80, "K"),
        "header-advertisement": { product: { price: 1, offers: [{ id: "ad1", price: 1 }] }, content: kAd },
        article: { plain: kBody },
      },
    },
  };
  const full = JSON.stringify(k).length;
  assert.ok(full >= 8000, `state JSON is >=8k (${full})`);
  const ex = extractEmbeddedData(nextShellOf(k));
  assert.equal(ex.found, true);
  assert.ok(ex.text.includes("body-first"), "body-first path taken");
  assert.ok(ex.text.includes("K_BODY_KEY_SENTENCE"), "real body emitted");
  assert.ok(!ex.text.includes("K_AD_COPY_TOKEN"), "advertisement copy never emitted");
});

ok("L1: body buried under a generic noise key (page) survives denoising in a large state", () => {
  const lBody = ("L1_BODY_KEY_SENTENCE " + "这是藏在通用噪音键下的正文，必须在降级路径中保住。".repeat(20)).padEnd(900, "。");
  const l1 = {
    props: {
      pageProps: {
        navList: navNoise(60, "L1"),
        commentList: commentNoise(60, "L1"),
        page: { article: { plain: lBody } },
      },
    },
  };
  const full = JSON.stringify(l1).length;
  assert.ok(full >= 8000, `state JSON is >=8k (${full})`);
  const ex = extractEmbeddedData(nextShellOf(l1));
  assert.equal(ex.found, true);
  assert.ok(!ex.text.includes("body-first"), "a body under a noise key must not trigger body-first");
  assert.ok(ex.text.includes("L1_BODY_KEY_SENTENCE"), "body under page survives denoising");
  assert.ok(!ex.text.includes("导航菜单项"), "navList noise still stripped");
});

ok("L2: body buried under a generic noise key survives in a small state", () => {
  const l2 = { props: { pageProps: { page: { article: { plain: "L2_BODY_KEY_SENTENCE " + "正文内容。".repeat(8) } } } } };
  const full = JSON.stringify(l2).length;
  assert.ok(full < 8000, `state JSON is small (${full})`);
  const ex = extractEmbeddedData(nextShellOf(l2));
  assert.equal(ex.found, true);
  assert.ok(!ex.text.includes("body-first"), "small state never triggers body-first");
  assert.ok(ex.text.includes("L2_BODY_KEY_SENTENCE"), "body under page survives denoising");
});

ok("M: weighted appendix keeps price/offers/specs ahead of a flood of ratings", () => {
  const mBody = ("M_BODY_KEY_SENTENCE " + "这是正文内容，用来验证权重排序的附录不会被评分淹没。".repeat(60)).padEnd(3000, "。");
  const rated = Array.from({ length: 60 }, (_, i) => ({ id: i, user: `用户${i}`, rating: 1 + (i % 5), createdAt: "2026-12-01" }));
  const m = {
    props: {
      pageProps: {
        navList: navNoise(40, "M"),
        commentList: rated,
        articleInfo: { title: "M 标题", plain: mBody },
        product: { price: 4242, offers: [{ id: "m1", price: 4242 }], specs: { cpu: "8 核" } },
      },
    },
  };
  const full = JSON.stringify(m).length;
  assert.ok(full >= 8000, `state JSON is >=8k (${full})`);
  const ex = extractEmbeddedData(nextShellOf(m));
  assert.equal(ex.found, true);
  assert.ok(ex.text.includes("body-first"), "body-first path taken");
  assert.ok(ex.text.includes("M_BODY_KEY_SENTENCE"), "body recovered");
  assert.ok(ex.text.includes("4242"), "price kept in the appendix");
  assert.ok(ex.text.includes("offers"), "offers kept in the appendix");
  assert.ok(ex.text.includes("specs"), "specs kept in the appendix");
  assert.ok(ex.text.includes("structured entries omitted"), "omission marker present");
});

ok("N: a literal __proto__ key in the state survives denoising", () => {
  // JSON.parse creates a real own property named "__proto__" (an object literal would set the prototype).
  const state = JSON.parse(`{"props":{"pageProps":{"navList":[{"t":"导航菜单项"}],"__proto__":{"PROTO_KEY_VALUE":"保留我","price":31.31}}}}`);
  const ex = extractEmbeddedData(nextShellOf(state), { maxChars: 40000 });
  assert.equal(ex.found, true);
  assert.ok(ex.text.includes("PROTO_KEY_VALUE"), "__proto__ own property kept");
  assert.ok(ex.text.includes("31.31"), "price under __proto__ kept");
  assert.ok(!ex.text.includes("导航菜单项"), "pure noise still stripped");
});

ok("O: appendix reports when the structured scan limit was reached", () => {
  const oBody = ("O_BODY_KEY_SENTENCE " + "正文内容，用来验证扫描上限标记。".repeat(120)).padEnd(6000, "。");
  const o = {
    props: {
      pageProps: {
        articleInfo: { plain: oBody },
        reviewList: Array.from({ length: 5100 }, () => ({ rating: 5 })),
      },
    },
  };
  const full = JSON.stringify(o).length;
  assert.ok(full >= 8000, `state JSON is >=8k (${full})`);
  const ex = extractEmbeddedData(nextShellOf(o), { maxChars: 40000 });
  assert.equal(ex.found, true);
  assert.ok(ex.text.includes("body-first"), "body-first path taken");
  assert.ok(ex.text.includes("O_BODY_KEY_SENTENCE"), "body recovered");
  assert.ok(ex.text.includes("structured scan limit reached"), "scan-limit marker present");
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
