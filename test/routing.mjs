import { makeSearchProvider } from "../lib/engines.js";
import { createProxyResolver } from "../lib/proxy-detect.js";

const cfg = {
  bingMarket: "",
  bingDirectHost: "https://cn.bing.com/search",
  bingProxyHost: "https://www.bing.com/search",
  perEngineTimeoutMs: 10000,
  searchBudgetMs: 16000,
  hedgeMs: 2500,
  fetchTimeoutMs: 12000,
  fetchMaxBytes: 5000000,
  fetchMaxChars: 100000,
  blockedDomains: [],
};

const show = (l, s) => {
  console.log(`\n[${l}] ${s.length} results`);
  for (const x of s.slice(0, 3)) console.log("  -", (x.title || "").slice(0, 55), "|", x.url);
};

// 1) DOMESTIC Chinese query WITHOUT proxy -> must work via cn.bing direct
try {
  const p = makeSearchProvider({ cfg, engines: ["bing"], maxResults: 6, proxy: null });
  const t0 = Date.now();
  const r = await p.search({ query: "postgresql 命令行 安装", maxResults: 6 }, undefined);
  show(`ZH no-proxy ${Date.now() - t0}ms`, r.sources);
} catch (e) { console.log("\n[ZH no-proxy] ERROR:", e.message); }

// 2) OVERSEAS English query WITH auto-detected proxy across default v0.4.0 5-engine list
try {
  const resolver = createProxyResolver();
  const det = await resolver.resolve(true);
  const pa = det.url || null;
  console.log(`\n[Auto-detected proxy] url=${pa} source=${det.source}`);
  const p = makeSearchProvider({ cfg, engines: ["bing", "baidu", "exa", "tavily", "ddg-lite"], maxResults: 6, proxy: pa });
  const t0 = Date.now();
  const r = await p.search({ query: "what is model context protocol", maxResults: 6 }, undefined);
  show(`EN with-proxy ${Date.now() - t0}ms`, r.sources);
  console.log("  engineStats:", JSON.stringify(p.getStats().map((s) => `${s.name}:ok=${s.ok},empty=${s.empty},fail=${s.fail}`)));
} catch (e) { console.log("\n[EN with-proxy] ERROR:", e.message); }

console.log("\nROUTING TEST DONE");
