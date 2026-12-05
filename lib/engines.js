/**
 * Engine + fetch layer for dsh-smart-websearch (v0.4.1).
 * ZERO npm dependencies — built exclusively on Node.js >= 22.19 built-ins and ./net.js + ./extract.js.
 *
 * Search engines (5): Bing (cn direct / www proxy-or-direct), Baidu (mu direct extract + bounded redirect),
 * Exa (BYOK REST / keyless MCP), Tavily (BYOK / keyless), DuckDuckGo-Lite.
 * Features: hedged fallback, failure classification + per-engine cooldown, runtime stats,
 * inflight deduplication, time-range filtering, domain blocklist, Markdown negotiation, SSRF guard, fetch cache.
 *
 * @license Apache-2.0
 */
import { extractEmbeddedData, hasEmbeddedMarkers, pruneHtmlBoilerplate, visibleTextLength } from "./extract.js";
import {
  DEFAULT_FAKE_IP_CIDRS,
  classifyEngineError,
  describeError,
  httpFetch,
  isFatalValidationError,
  isTransientNetworkError,
  maskProxyUrl,
  normalizeUrlForDedupe,
  queryOverlapTokens,
  safeSlice,
  stripLoneSurrogates,
  stripTrackingParams,
} from "./net.js";

export { describeError };

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const BING_URL = "https://www.bing.com/search";
const DDG_LITE_URL = "https://lite.duckduckgo.com/lite/";
const EXA_API_URL = "https://api.exa.ai/search";
const EXA_MCP_URL = "https://mcp.exa.ai/mcp";
const TAVILY_URL = "https://api.tavily.com/search";
const ACCEPT_LANG = "zh-CN,zh;q=0.9,en;q=0.8";

/* ── Time range parsing ── */

const TIME_DAYS = { day: 1, week: 7, month: 30, year: 365 };

export function parseTimeRange(input) {
  if (input === undefined || input === null) return undefined;
  if (typeof input === "object") {
    if (typeof input.after === "string" && /^\d{4}-\d{2}-\d{2}/.test(input.after)) {
      return { after: input.after.slice(0, 10) };
    }
    if (typeof input.days === "number" && Number.isFinite(input.days) && input.days > 0) {
      return { days: input.days };
    }
    return undefined;
  }
  const s = String(input).trim().toLowerCase();
  if (!s) return undefined;
  if (TIME_DAYS[s]) return { days: TIME_DAYS[s] };
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return { after: s };
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(h|hour|hours|d|day|days|w|week|weeks|mo|month|months|y|year|years)$/);
  if (m) {
    const n = parseFloat(m[1]);
    const u = m[2][0];
    const days = u === "h" ? n / 24 : u === "d" ? n : u === "w" ? n * 7 : u === "m" ? n * 30 : n * 365;
    if (days > 0) return { days };
  }
  return undefined;
}

function resolveTimeSpan(tr) {
  if (!tr) return null;
  const now = Date.now();
  if (tr.after) {
    const startMs = Date.parse(`${tr.after}T00:00:00Z`);
    if (!Number.isFinite(startMs)) return null;
    return { after: tr.after, startMs, endMs: now, days: Math.max(1, (now - startMs) / 86400000) };
  }
  if (tr.days > 0) {
    const startMs = now - tr.days * 86400000;
    return { after: new Date(startMs).toISOString().slice(0, 10), startMs, endMs: now, days: tr.days };
  }
  return null;
}

function approximateTimeBucket(days) {
  if (days <= 2) return "day";
  if (days <= 14) return "week";
  if (days <= 90) return "month";
  return "year";
}

/* ── Parsing & domain filtering helpers ── */

function decodeEntities(text) {
  return String(text)
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#x27;/g, "'")
    .replace(/&nbsp;/g, " ").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function stripTags(html) {
  return decodeEntities(String(html).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
}

function cleanSnippet(text, max = 300) {
  if (!text) return text;
  const cleaned = String(text).replace(/\s+/g, " ").trim();
  return safeSlice(cleaned, max);
}

function normalizeBlockedDomain(entry) {
  return String(entry ?? "")
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/:\d+$/, "")
    .replace(/^www\./, "")
    .replace(/^\.+/, "");
}

export function isDomainBlocked(urlStr, blockedDomains) {
  if (!blockedDomains || blockedDomains.length === 0) return false;
  let host;
  try { host = new URL(urlStr).hostname.toLowerCase().replace(/^www\./, ""); } catch { return false; }
  for (const raw of blockedDomains) {
    const d = normalizeBlockedDomain(raw);
    if (!d) continue;
    if (host === d || host.endsWith("." + d)) return true;
  }
  return false;
}

function uniqueSources(sources, limit, blockedDomains = []) {
  const seen = new Set();
  const out = [];
  for (const s of sources) {
    const cleanUrl = stripTrackingParams(s.url);
    if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) continue;
    if (isDomainBlocked(cleanUrl, blockedDomains)) continue;
    const dedupeKey = normalizeUrlForDedupe(cleanUrl);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({
      url: cleanUrl,
      ...(s.title ? { title: safeSlice(stripLoneSurrogates(s.title), 200) } : {}),
      ...(s.snippet ? { snippet: cleanSnippet(s.snippet, 300) } : {}),
      ...(s.publishedAt ? { publishedAt: String(s.publishedAt) } : {}),
    });
    if (out.length >= limit) break;
  }
  return out;
}

function extractDdgUrl(rel) {
  if (!rel) return null;
  const m = rel.match(/uddg=([^&]+)/);
  if (m) { try { return decodeURIComponent(m[1]); } catch { return m[1]; } }
  if (rel.startsWith("//")) return `https:${rel}`;
  return rel;
}

function extractBingUrl(href) {
  if (!href) return href;
  const url = decodeEntities(href);
  if (!/^https?:\/\/(www\.)?bing\.com\/ck\/a/i.test(url)) return url;
  try {
    const u = new URL(url).searchParams.get("u");
    if (!u) return url;
    const b64 = u.startsWith("a1") ? u.slice(2) : u;
    const decoded = Buffer.from(b64.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    return /^https?:\/\//i.test(decoded) ? decoded : url;
  } catch { return url; }
}

function looksRelevant(query, sources) {
  const tokens = queryOverlapTokens(query);
  if (tokens.length === 0) return true;
  const strong = tokens.filter((t) => !/^\d+$/.test(t));
  const usable = strong.length > 0 ? strong : tokens;
  const matched = new Set();
  let relevant = 0;
  for (const s of sources) {
    const hay = `${s.title ?? ""} ${s.snippet ?? ""} ${s.url ?? ""}`.toLowerCase();
    const hits = usable.filter((t) => hay.includes(t.toLowerCase()));
    if (hits.length > 0) { relevant += 1; for (const h of hits) matched.add(h); }
  }
  const enoughSources = relevant >= Math.max(1, Math.ceil(sources.length / 3));
  const cjkTokens = usable.filter((t) => /[\u4e00-\u9fff]/.test(t));
  const asciiTokens = usable.filter((t) => !/[\u4e00-\u9fff]/.test(t));
  const mixed = cjkTokens.length > 0 && asciiTokens.length > 0;
  const allAsciiHit = mixed && asciiTokens.every((t) => matched.has(t));
  return enoughSources && (usable.length <= 1 ? matched.size >= 1 : (matched.size >= 2 || allAsciiHit));
}

/* ── Shared HTML fetcher with bot-wall detection ── */

const ANTI_BOT_STRONG_RE = /unusual traffic|robot check|verify you are human|wappass\.baidu\.com|百度安全验证/i;
const ANTI_BOT_WEAK_RE = /anomaly|captcha/i;
const SERP_RESULT_HINT_RE = /class="b_algo"|class=['"]result-link['"]|class="result(?:-op)? c-container/i;

async function fetchSearchHtml(url, { signal, timeoutMs, acceptLang, proxy, engineLabel, fetchImpl }) {
  const res = await httpFetch(url, {
    signal,
    timeoutMs,
    proxy,
    fetchImpl,
    headers: {
      "User-Agent": UA,
      "Accept-Language": acceptLang ?? ACCEPT_LANG,
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    },
  });
  if (res.status === 202) {
    await res.body?.cancel?.().catch(() => {});
    throw new Error(`${engineLabel} bot-wall challenge (HTTP 202)`);
  }
  if (!res.ok) {
    await res.body?.cancel?.().catch(() => {});
    throw new Error(`${engineLabel} HTTP ${res.status}`);
  }
  const finalUrl = res.url || url;
  const html = await res.text();
  const head = html.slice(0, 4000);
  if (/wappass\.baidu\.com/i.test(finalUrl) || ANTI_BOT_STRONG_RE.test(head)) {
    throw new Error(`${engineLabel} bot-wall challenge (captcha/anomaly)`);
  }
  if (!SERP_RESULT_HINT_RE.test(html)) {
    const cleanedHead = head
      .replace(/<title[\s\S]*?<\/title>/gi, " ")
      .replace(/<input[^>]*>/gi, " ");
    if (ANTI_BOT_WEAK_RE.test(cleanedHead)) {
      throw new Error(`${engineLabel} bot-wall challenge (captcha/anomaly)`);
    }
  }
  return { html, url: finalUrl };
}

/* ── Search engines ── */

async function tryBing(query, maxResults, opts, signal, cfg, host, proxy, acceptLang, fetchImpl) {
  const params = new URLSearchParams({ q: query });
  if (cfg.bingMarket) params.set("mkt", cfg.bingMarket);
  params.set("adlt", opts?.safeSearch === "strict" ? "strict" : opts?.safeSearch === "moderate" ? "moderate" : "off");
  const parsedTr = parseTimeRange(opts?.timeRange);
  const span = resolveTimeSpan(parsedTr);
  if (span) {
    if (span.days <= 1 && !parsedTr?.after) params.set("filters", 'ex1:"ez1"');
    else if (span.days <= 7 && !parsedTr?.after) params.set("filters", 'ex1:"ez2"');
    else if (span.days <= 31 && !parsedTr?.after) params.set("filters", 'ex1:"ez3"');
    else {
      const startDay = Math.floor(span.startMs / 86400000);
      const endDay = Math.floor(span.endMs / 86400000);
      params.set("filters", `ex1:"ez5_${startDay}_${endDay}"`);
    }
  }
  const { html } = await fetchSearchHtml(`${host}?${params}`, {
    signal,
    timeoutMs: cfg.perEngineTimeoutMs,
    acceptLang,
    proxy,
    engineLabel: "bing",
    fetchImpl,
  });
  const blocks = html.match(/<li class="b_algo"[\s\S]*?<\/li>/g) ?? [];
  const sources = [];
  for (const block of blocks) {
    const hrefMatch = block.match(/<a[^>]*href="(https?:\/\/[^"]+)"/);
    const titleMatch = block.match(/<h2[^>]*>[\s\S]*?<a[^>]*>(.*?)<\/a>[\s\S]*?<\/h2>/);
    const snippetMatch = block.match(/<p[^>]*>([\s\S]*?)<\/p>/);
    if (!hrefMatch) continue;
    sources.push({
      url: extractBingUrl(hrefMatch[1]),
      ...(titleMatch ? { title: stripTags(titleMatch[1]) } : {}),
      ...(snippetMatch ? { snippet: stripTags(snippetMatch[1]) } : {}),
    });
  }
  if (sources.length > 0 && !looksRelevant(query, sources)) return [];
  return uniqueSources(sources, maxResults, cfg.blockedDomains);
}

export async function searchBing(query, maxResults, opts, signal, cfg, proxy, fetchImpl) {
  const cjk = /[\u4e00-\u9fff]/.test(query);
  const directHost = cfg.bingDirectHost || "https://cn.bing.com/search";
  const proxyHost = cfg.bingProxyHost || BING_URL;
  const paths = cjk
    ? [{ host: directHost, proxy: undefined, lang: "zh-CN,zh;q=0.9" },
       ...(proxy ? [{ host: proxyHost, proxy, lang: ACCEPT_LANG }] : [])]
    : [...(proxy ? [{ host: proxyHost, proxy, lang: "en-US,en;q=0.9" }] : []),
       { host: directHost, proxy: undefined, lang: ACCEPT_LANG }];
  let lastErr = null;
  for (const p of paths) {
    try {
      const sources = await tryBing(query, maxResults, opts, signal, cfg, p.host, p.proxy, p.lang, fetchImpl);
      if (sources.length > 0) return sources;
    } catch (e) {
      lastErr = e;
    }
  }
  if (lastErr) throw lastErr;
  return [];
}

export async function searchDdgLite(query, maxResults, opts, signal, cfg, proxy, fetchImpl) {
  const params = new URLSearchParams({ q: query });
  params.set("adlt", opts?.safeSearch === "strict" ? "1" : opts?.safeSearch === "moderate" ? "0" : "-1");
  const span = resolveTimeSpan(parseTimeRange(opts?.timeRange));
  if (span) {
    params.set("df", span.days <= 1 ? "d" : span.days <= 7 ? "w" : span.days <= 31 ? "m" : "y");
  }
  const { html } = await fetchSearchHtml(`${DDG_LITE_URL}?${params}`, {
    signal,
    timeoutMs: cfg.perEngineTimeoutMs,
    proxy,
    engineLabel: "ddg",
    fetchImpl,
  });
  const linkMatches = html.match(/<a[^>]*class=['"]result-link['"][^>]*>[\s\S]*?<\/a>/g) ?? [];
  const snippetMatches = html.match(/class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/g) ?? [];
  const sources = [];
  for (let i = 0; i < linkMatches.length; i++) {
    const tag = linkMatches[i];
    const hrefMatch = tag.match(/href="([^"]*)"/);
    const titleMatch = tag.match(/class=['"]result-link['"][^>]*>(.*?)<\/a>/);
    if (!hrefMatch) continue;
    const url = extractDdgUrl(hrefMatch[1]);
    if (!url) continue;
    const snippet = snippetMatches[i]?.match(/class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/)?.[1];
    sources.push({ url, ...(titleMatch ? { title: stripTags(titleMatch[1]) } : {}), ...(snippet ? { snippet: stripTags(snippet) } : {}) });
  }
  if (sources.length > 0 && !looksRelevant(query, sources)) return [];
  return uniqueSources(sources, maxResults, cfg.blockedDomains);
}

async function resolveRedirect(url, signal, timeoutMs, fetchImpl) {
  for (const method of ["HEAD", "GET"]) {
    try {
      let current = url;
      for (let i = 0; i < 3; i++) {
        const res = await httpFetch(current, { method, signal, timeoutMs, redirect: "manual", fetchImpl, headers: { "User-Agent": UA } });
        await res.body?.cancel?.().catch(() => {});
        const loc = res.headers.get("location");
        if (res.status >= 300 && res.status < 400 && loc) {
          current = new URL(loc, current).toString();
          if (!/baidu\.com\/link\?/.test(current)) return current;
        } else if (method === "HEAD" && (res.status === 405 || res.status === 403 || res.status === 400)) {
          break; // Retry with GET
        } else {
          return current !== url ? current : null;
        }
      }
      if (current !== url) return current;
    } catch {
      if (method === "GET") return null;
    }
  }
  return null;
}

async function mapWithConcurrency(items, concurrency, fn) {
  const out = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Baidu-owned hosts that are never a source page: SERP / redirect endpoints and Baidu's own product cards.
 * Every other baidu.com host (baike, zhidao, tieba, baijiahao, jingyan, wenku, xueshu, haokan, pan…) is real
 * content and must never be dropped — only ad markers / ad tracking params decide that.
 */
const BAIDU_NON_CONTENT_HOSTS = new Set([
  "baidu.com",
  "www.baidu.com",
  "nourl.ubs.baidu.com",
  "chat.baidu.com",
  "image.baidu.com",
  "abg.baidu.com",
  "easylearn.baidu.com",
]);

function isBaiduNonContentHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  if (BAIDU_NON_CONTENT_HOSTS.has(h)) return true;
  return h.endsWith(".recommend_list.baidu.com") || h.endsWith(".ubs.baidu.com");
}

function isUsableBaiduMu(muUrl) {
  try {
    const u = new URL(muUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    return !isBaiduNonContentHost(u.hostname);
  } catch {
    return false;
  }
}

/** Structural ad / promotion markers Baidu renders inside a result container (never plain snippet text). */
const BAIDU_AD_MARKER_RE = /class="[^"]*ec-tuiguang|data-tuiguang=|ecfc-tuiguang/i;
/** Tracking params that only appear on promoted / aladdin cards. */
const BAIDU_AD_PARAM_RE = /[?&](?:fr=aladdin|aigcsid=|us=newvui|bd_vid=)/i;
const BAIDU_AD_PATH_RE = /baidu\.com\/baidu\.php/i;

/** Third-party affiliate / click-tracking redirect hosts: a tracking link, never the source page. */
const AFFILIATE_REDIRECT_HOSTS = new Set([
  "s.click.taobao.com",
  "click.taobao.com",
  "c.click.taobao.com",
  "s.click.jd.com",
  "union-click.jd.com",
]);

/**
 * Drop non-source results: ad redirects (`baidu.php`), aladdin/promoted tracking URLs, the handful of
 * Baidu hosts that are product cards rather than source pages, and third-party affiliate click trackers.
 * An unresolved organic redirect (`baidu.com/link?url=…`) stays usable and is judged after resolution.
 */
function isNonContentResult(urlStr) {
  if (BAIDU_AD_PATH_RE.test(urlStr) || BAIDU_AD_PARAM_RE.test(urlStr)) return true;
  if (/baidu\.com\/link\?/i.test(urlStr)) return false;
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return isBaiduNonContentHost(host) || AFFILIATE_REDIRECT_HOSTS.has(host);
  } catch {
    return false;
  }
}

export async function searchBaidu(query, maxResults, opts, signal, cfg, fetchImpl) {
  const host = cfg.baiduHost || "https://www.baidu.com/s";
  const params = new URLSearchParams({ wd: query });
  const span = resolveTimeSpan(parseTimeRange(opts?.timeRange));
  if (span) {
    params.set("gpc", `stf=${Math.floor(span.startMs / 1000)},${Math.floor(span.endMs / 1000)}|stftype=1`);
  }
  const { html } = await fetchSearchHtml(`${host}?${params}`, {
    signal,
    timeoutMs: cfg.perEngineTimeoutMs,
    acceptLang: "zh-CN,zh;q=0.9",
    engineLabel: "baidu",
    fetchImpl,
  });
  const containers = html.match(/<div[^>]*class="result(?:-op)? c-container[^"]*"[\s\S]*?(?=<div[^>]*class="result(?:-op)? c-container|<div id="page|$)/g) ?? [];
  const items = [];
  for (const c of containers) {
    if (BAIDU_AD_MARKER_RE.test(c)) continue; // promoted / ad container
    const h3 = c.match(/<h3[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!h3) continue;
    const mu = /\bmu="(https?:\/\/[^"]+)"/i.exec(c);
    const muUrl = mu ? decodeEntities(mu[1]) : "";
    const rawUrl = muUrl && isUsableBaiduMu(muUrl) ? muUrl : decodeEntities(h3[1]);
    if (!/^https?:\/\//i.test(rawUrl)) continue;
    if (BAIDU_AD_PATH_RE.test(rawUrl) || BAIDU_AD_PARAM_RE.test(rawUrl)) continue; // ad redirect / tracking URL
    const snip =
      c.match(/class="[^"]*content-right[^"]*"[^>]*>([\s\S]*?)<\/span>/) ||
      c.match(/<span[^>]*class="[^"]*c-color-text[^"]*"[^>]*>([\s\S]*?)<\/span>/) ||
      c.match(/<div[^>]*class="[^"]*c-abstract[^"]*"[^>]*>([\s\S]*?)<\/div>/);
    items.push({
      url: rawUrl,
      title: stripTags(h3[2]),
      ...(snip ? { snippet: stripTags(snip[1]) } : {}),
    });
  }
  // Resolve redirects in small chunks until maxResults survivors are collected, so ad / non-content cards
  // dropped after resolution are replaced by later organic results without over-resolving the whole page.
  const survivors = [];
  const batchSize = 4;
  for (let start = 0; start < items.length && survivors.length < maxResults; start += batchSize) {
    const batch = items.slice(start, start + batchSize).filter((it) => !isDomainBlocked(it.url, cfg.blockedDomains));
    if (batch.length === 0) continue;
    await mapWithConcurrency(batch, 4, async (it) => {
      if (/baidu\.com\/link\?/.test(it.url)) {
        const real = await resolveRedirect(it.url, signal, 3000, fetchImpl);
        if (real) it.url = real;
      }
    });
    for (const it of batch) {
      if (isNonContentResult(it.url) || isDomainBlocked(it.url, cfg.blockedDomains)) continue;
      survivors.push(it);
      if (survivors.length >= maxResults) break;
    }
  }
  const unblocked = survivors.slice(0, maxResults);
  if (unblocked.length > 0 && !looksRelevant(query, unblocked)) return [];
  return uniqueSources(unblocked, maxResults, cfg.blockedDomains);
}

function parseMcpEnvelope(rawText) {
  const raw = String(rawText ?? "").trim();
  if (!raw) return null;
  try {
    const direct = JSON.parse(raw);
    if (direct && typeof direct === "object") return direct;
  } catch {}
  for (const event of raw.split(/\r?\n\r?\n/)) {
    const dataLines = event.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, ""));
    if (!dataLines.length) continue;
    try {
      const parsed = JSON.parse(dataLines.join("\n"));
      if (parsed && (parsed.result !== undefined || parsed.error !== undefined)) return parsed;
    } catch {}
  }
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    try {
      const parsed = JSON.parse(line.slice(5).replace(/^ /, ""));
      if (parsed && (parsed.result !== undefined || parsed.error !== undefined)) return parsed;
    } catch {}
  }
  return null;
}

export async function searchExa(query, maxResults, opts, signal, cfg, proxy, fetchImpl) {
  const apiKey = String(cfg.exaApiKey ?? "").trim();
  const span = resolveTimeSpan(parseTimeRange(opts?.timeRange));
  if (apiKey) {
    const body = {
      query,
      type: "auto",
      contents: { highlights: { highlightsPerUrl: 1 } },
      numResults: Math.min(Math.max(maxResults || 8, 1), 20),
      ...(span ? { startPublishedDate: span.after } : {}),
    };
    const res = await httpFetch(EXA_API_URL, {
      method: "POST",
      proxy,
      signal,
      timeoutMs: cfg.perEngineTimeoutMs,
      fetchImpl,
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`exa HTTP ${res.status}: ${detail.slice(0, 160)}`);
    }
    const data = await res.json();
    const sources = (data.results ?? []).map((r) => ({
      url: r.url,
      ...(r.title ? { title: r.title } : {}),
      ...(r.highlights?.[0] ? { snippet: r.highlights[0] } : r.text ? { snippet: r.text } : {}),
      ...(r.publishedDate ? { publishedAt: r.publishedDate } : {}),
    }));
    return uniqueSources(sources, maxResults, cfg.blockedDomains);
  }

  // Keyless public Exa MCP endpoint
  const res = await httpFetch(EXA_MCP_URL, {
    method: "POST",
    proxy,
    signal,
    timeoutMs: cfg.perEngineTimeoutMs,
    fetchImpl,
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: { name: "web_search_exa", arguments: { query, numResults: Math.min(Math.max(maxResults || 6, 1), 15) } },
    }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`exa-mcp HTTP ${res.status}: ${detail.slice(0, 160)}`);
  }
  const rawText = await res.text();
  const env = parseMcpEnvelope(rawText);
  if (!env || env.error) throw new Error(`exa-mcp error: ${env?.error?.message ?? "invalid response"}`);
  if (env.result?.isError) throw new Error(`exa-mcp tool error`);
  const textBlocks = (env.result?.content ?? []).filter((b) => b?.type === "text").map((b) => b.text).join("\n");
  const sources = [];
  for (const block of textBlocks.split(/\n(?=Title:)/)) {
    const title = block.match(/^Title: (.+)$/m)?.[1];
    const url = block.match(/^URL: (\S+)$/m)?.[1];
    const published = block.match(/^Published: (.+)$/m)?.[1];
    const highlights = block.split(/^Highlights:$/m)[1]?.split("\n")
      .filter((l) => l.trim() && !l.trim().startsWith("...")).slice(0, 3).join(" ");
    if (!url) continue;
    sources.push({
      url,
      ...(title ? { title } : {}),
      ...(highlights ? { snippet: highlights } : {}),
      ...(published && /^\d{4}-\d{2}-\d{2}/.test(published) ? { publishedAt: published } : {}),
    });
  }
  return uniqueSources(sources, maxResults, cfg.blockedDomains);
}

export async function searchTavily(query, maxResults, opts, signal, cfg, proxy, fetchImpl) {
  const apiKey = String(cfg.tavilyApiKey ?? "").trim();
  const span = resolveTimeSpan(parseTimeRange(opts?.timeRange));
  const body = {
    query,
    max_results: Math.min(Math.max(maxResults || 8, 1), 20),
    search_depth: "basic",
    ...(span ? { time_range: approximateTimeBucket(span.days) } : {}),
  };
  const res = await httpFetch(TAVILY_URL, {
    method: "POST",
    proxy,
    signal,
    timeoutMs: cfg.perEngineTimeoutMs,
    fetchImpl,
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : { "x-tavily-access-mode": "keyless" }),
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`tavily HTTP ${res.status}: ${detail.slice(0, 160)}`);
  }
  const data = await res.json();
  const sources = (data.results ?? []).filter((r) => r.url).map((r) => ({
    url: r.url,
    ...(r.title ? { title: String(r.title) } : {}),
    ...(r.content ? { snippet: String(r.content) } : {}),
  }));
  return uniqueSources(sources, maxResults, cfg.blockedDomains);
}

/* ── Engine stats & cooldown tracker ── */

const COOLDOWN_MS = {
  "bot-wall": 300_000,
  quota: 1_800_000,
  auth: Number.MAX_SAFE_INTEGER,
};

/**
 * Consecutive empty answers before an engine gets a short "empty" cooldown.
 * Keeps a persistently useless engine (e.g. Bing through an exit that serves junk) from
 * costing ~0.4s on every query, while a single niche-query miss never penalises a good engine.
 */
const EMPTY_STREAK_THRESHOLD = 3;
const EMPTY_COOLDOWN_MS = 300_000;

export function createEngineStats(secrets = []) {
  const map = new Map();
  const ensure = (name) => {
    let rec = map.get(name);
    if (!rec) {
      rec = {
        name,
        calls: 0,
        ok: 0,
        empty: 0,
        fail: 0,
        emptyStreak: 0,
        totalMs: 0,
        lastError: null,
        lastErrorClass: null,
        cooldownUntil: 0,
        cooldownReason: null,
      };
      map.set(name, rec);
    }
    return rec;
  };
  return {
    isCooling(name, now = Date.now()) {
      const rec = map.get(name);
      if (!rec || !rec.cooldownUntil) return false;
      if (rec.cooldownUntil <= now) {
        rec.cooldownUntil = 0;
        rec.cooldownReason = null;
        return false;
      }
      return true;
    },
    cooldownUntil(name) {
      return map.get(name)?.cooldownUntil ?? 0;
    },
    recordSuccess(name, durationMs, count) {
      const rec = ensure(name);
      rec.calls += 1;
      rec.totalMs += Math.max(0, durationMs);
      if (count > 0) {
        rec.ok += 1;
        rec.emptyStreak = 0;
        rec.cooldownUntil = 0;
        rec.cooldownReason = null;
        rec.lastError = null;
        rec.lastErrorClass = null;
      } else {
        rec.empty += 1;
        rec.emptyStreak += 1;
        if (rec.emptyStreak >= EMPTY_STREAK_THRESHOLD) {
          const now = Date.now();
          // An active cooldown (bot-wall / quota / auth / empty) is never relabeled or extended by an
          // empty streak: only a free engine gets the short `empty` cooldown.
          if (rec.cooldownUntil <= now) {
            rec.cooldownUntil = now + EMPTY_COOLDOWN_MS;
            rec.cooldownReason = "empty";
          }
          rec.emptyStreak = 0;
        }
      }
    },
    recordFailure(name, durationMs, err, { hasApiKey = false } = {}) {
      const rec = ensure(name);
      rec.calls += 1;
      rec.fail += 1;
      rec.emptyStreak = 0;
      rec.totalMs += Math.max(0, durationMs);
      const cls = classifyEngineError(err, { hasApiKey });
      rec.lastError = describeError(err, secrets);
      rec.lastErrorClass = cls;
      const delay = COOLDOWN_MS[cls];
      if (delay) {
        rec.cooldownUntil = delay === Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : Date.now() + delay;
        rec.cooldownReason = cls;
      }
    },
    snapshot(now = Date.now()) {
      const out = [];
      for (const rec of map.values()) {
        const coolingMs = rec.cooldownUntil > now
          ? (rec.cooldownUntil === Number.MAX_SAFE_INTEGER ? -1 : rec.cooldownUntil - now)
          : 0;
        out.push({
          name: rec.name,
          calls: rec.calls,
          ok: rec.ok,
          empty: rec.empty,
          fail: rec.fail,
          emptyStreak: rec.emptyStreak,
          avgMs: rec.calls > 0 ? Math.round(rec.totalMs / rec.calls) : 0,
          coolingMs,
          cooldownReason: coolingMs !== 0 ? rec.cooldownReason : null,
          lastError: rec.lastError,
          lastErrorClass: rec.lastErrorClass,
        });
      }
      return out;
    },
  };
}

/* ── Hedged fallback orchestration ── */

export async function searchWithHedge(engineFns, { budgetMs, hedgeMs, signal, stats, secrets = [] }) {
  const deadline = Date.now() + budgetMs;
  let launched = 0;
  const settled = [];
  const inflight = new Set();
  let wake = null;
  const wakeUp = () => { const f = wake; wake = null; if (f) f(); };

  const launch = () => {
    if (signal?.aborted) return false;
    if (launched >= engineFns.length) return false;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    const { name: eng, hasApiKey = false, fn } = engineFns[launched++];
    const controller = new AbortController();
    const eff = AbortSignal.any([...(signal ? [signal] : []), controller.signal, AbortSignal.timeout(remaining)]);
    const task = { name: eng, controller };
    const t0 = Date.now();
    inflight.add(task);
    Promise.resolve().then(() => fn(eff)).then(
      (sources) => {
        inflight.delete(task);
        stats?.recordSuccess(eng, Date.now() - t0, sources.length);
        settled.push({ name: eng, ok: true, sources });
        wakeUp();
      },
      (error) => {
        inflight.delete(task);
        if (!controller.signal.aborted && !signal?.aborted) {
          stats?.recordFailure(eng, Date.now() - t0, error, { hasApiKey });
        }
        settled.push({ name: eng, ok: false, error });
        wakeUp();
      },
    );
    return true;
  };

  const takeNext = async () => {
    if (settled.length > 0) return settled.shift();
    if (inflight.size === 0) return null;
    let timer = null;
    const scheduleHedge = () => {
      if (hedgeMs <= 0 || launched >= engineFns.length || signal?.aborted) return;
      const left = deadline - Date.now();
      if (left <= 0) return;
      timer = setTimeout(() => {
        if (signal?.aborted) return;
        if (launch()) scheduleHedge();
      }, Math.min(hedgeMs, left));
    };
    scheduleHedge();
    try {
      return await new Promise((resolve) => { wake = () => resolve(settled.shift() ?? null); });
    } finally { if (timer !== null) clearTimeout(timer); }
  };

  launch();
  const errors = [];
  for (;;) {
    if (signal?.aborted) {
      for (const t of inflight) { try { t.controller.abort(); } catch {} }
      throw signal.reason ?? new Error("aborted");
    }
    const rec = await takeNext();
    if (rec === null) {
      if (launched < engineFns.length) { if (signal?.aborted || Date.now() >= deadline) break; launch(); continue; }
      break;
    }
    if (rec.ok && rec.sources.length > 0) {
      for (const t of inflight) { try { t.controller.abort(); } catch {} }
      return { sources: rec.sources, engine: rec.name };
    }
    if (!rec.ok) errors.push(`${rec.name}: ${describeError(rec.error, secrets)}`);
    else errors.push(`${rec.name}: empty`);
    if (inflight.size === 0 && launched < engineFns.length) {
      if (signal?.aborted || Date.now() >= deadline) break;
      launch();
    }
  }
  throw new Error(`smart-websearch: no results (${errors.join("; ") || "all engines returned 0"})`);
}

/* ── Domestic-host detection (for fetch routing) ── */

const DOMESTIC_SUFFIXES = [".cn", ".com.cn", ".net.cn", ".org.cn", ".gov.cn", ".edu.cn"];
const DOMESTIC_DOMAINS = [
  "aliyun.com", "aliyuncs.com", "alibabacloud.com", "baidu.com", "bdstatic.com",
  "qianwenai.com", "qoder.cn", "doubao.com", "volces.com", "bytedance.com",
  "feishu.cn", "dingtalk.com", "taobao.com", "tmall.com", "jd.com", "qq.com",
  "bilibili.com", "zhihu.com", "csdn.net", "runoob.com", "jianshu.com",
  "cnblogs.com", "51cto.com", "oschina.net", "gitee.com", "gitcode.com",
  "deepseek.com", "modelscope.cn", "163.com", "126.com", "sina.com.cn",
  "sohu.com", "ifeng.com", "people.com.cn", "xinhuanet.com", "llmrates.ai",
  "juejin.cn", "yuque.com", "huaweicloud.com", "cloud.tencent.com",
  "tencentcloud.com", "sspai.com", "segmentfault.com", "infoq.cn",
  "npmmirror.com", "xiaohongshu.com", "douban.com", "weibo.com",
];

export function isDomesticHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  if (DOMESTIC_SUFFIXES.some((s) => h.endsWith(s))) return true;
  return DOMESTIC_DOMAINS.some((d) => h === d || h.endsWith("." + d));
}

/* ── Search provider factory ── */

export function makeSearchProvider({ cfg, engines, maxResults, proxy = null, resolveProxy, fetchImpl }) {
  const getProxy = typeof resolveProxy === "function" ? resolveProxy : async () => ({ url: proxy || null });
  const secrets = [cfg.exaApiKey, cfg.tavilyApiKey].filter(Boolean);
  const stats = createEngineStats(secrets);
  const cache = new Map();
  const inflight = new Map();
  const cacheTtl = cfg.cacheTtlMs > 0 ? cfg.cacheTtlMs : 0;
  const cacheMax = cfg.cacheMaxEntries > 0 ? cfg.cacheMaxEntries : 50;

  const cacheKey = (q, limit, req) => {
    const tr = parseTimeRange(req?.timeRange);
    const trKey = tr ? (tr.after ? `a:${tr.after}` : `d:${tr.days}`) : "";
    const safe = String(req?.safeSearch ?? "off");
    return `${q.toLowerCase().replace(/\s+/g, " ").trim()}|${limit}|${trKey}|${safe}`;
  };

  const buildChain = (query, limit, request, pa) => {
    const enabled = new Set(engines ?? ["bing", "baidu", "exa", "tavily", "ddg-lite"]);
    const directHost = cfg.bingDirectHost || "https://cn.bing.com/search";
    const proxyHost = cfg.bingProxyHost || BING_URL;
    const cjk = /[\u4e00-\u9fff]/.test(query);
    const hasTime = Boolean(parseTimeRange(request?.timeRange));

    const bingCn = enabled.has("bing")
      ? { name: "bing-cn", hasApiKey: false, time: true, fn: (sig) => tryBing(query, limit, request, sig, cfg, directHost, undefined, "zh-CN,zh;q=0.9", fetchImpl) }
      : null;
    const bingWww = enabled.has("bing")
      ? { name: "bing-www", hasApiKey: false, time: true, fn: (sig) => tryBing(query, limit, request, sig, cfg, proxyHost, pa, "en-US,en;q=0.9", fetchImpl) }
      : null;
    const baidu = enabled.has("baidu")
      ? { name: "baidu", hasApiKey: false, time: true, fn: (sig) => searchBaidu(query, limit, request, sig, cfg, fetchImpl) }
      : null;
    const exa = enabled.has("exa")
      ? { name: "exa", hasApiKey: Boolean(cfg.exaApiKey), time: Boolean(cfg.exaApiKey), fn: (sig) => searchExa(query, limit, request, sig, cfg, pa, fetchImpl) }
      : null;
    const tavily = enabled.has("tavily")
      ? { name: "tavily", hasApiKey: Boolean(cfg.tavilyApiKey), time: true, fn: (sig) => searchTavily(query, limit, request, sig, cfg, pa, fetchImpl) }
      : null;
    const ddg = enabled.has("ddg-lite")
      ? { name: "ddg", hasApiKey: false, time: true, fn: (sig) => searchDdgLite(query, limit, request, sig, cfg, pa, fetchImpl) }
      : null;

    // Compatible with direct/TUN setups (pa === undefined): never strip international engines.
    let chain = (cjk
      ? [bingCn, baidu, exa, tavily, bingWww, ddg]
      : [bingWww, exa, tavily, ddg, bingCn, baidu]
    ).filter(Boolean);

    if (hasTime) {
      chain = [...chain.filter((e) => e.time), ...chain.filter((e) => !e.time)];
    }

    const active = chain.filter((e) => !stats.isCooling(e.name));
    if (active.length > 0) return active;
    if (chain.length === 0) return [];
    // If every engine is cooling, release the one whose cooldown expires earliest.
    const sorted = [...chain].sort((a, b) => stats.cooldownUntil(a.name) - stats.cooldownUntil(b.name));
    return [sorted[0]];
  };

  const runSearch = async (query, limit, request, signal) => {
    const proxyInfo = await getProxy();
    const pa = proxyInfo?.url || undefined;
    const chain = buildChain(query, limit, request, pa);
    if (chain.length === 0) throw new Error("smart-websearch: no engines configured");
    const { sources } = await searchWithHedge(chain, {
      budgetMs: cfg.searchBudgetMs,
      hedgeMs: cfg.hedgeMs,
      signal,
      stats,
      secrets,
    });
    return sources;
  };

  return {
    id: "smart-websearch",
    title: "Smart WebSearch (Bing + Baidu + Exa + Tavily + DDG)",
    description: "Language-aware, hedged, cooldown-guarded search across Bing, Baidu, keyless Exa/Tavily, and DDG-Lite.",
    available: () => true,
    ready: () => true,
    getStats: () => stats.snapshot(),
    async testEngine(engineName, query = "deepseek", signal) {
      const proxyInfo = await getProxy();
      const pa = proxyInfo?.url || undefined;
      const hasApiKey = engineName === "exa" ? Boolean(cfg.exaApiKey) : engineName === "tavily" ? Boolean(cfg.tavilyApiKey) : false;
      const limit = 3;
      const t0 = Date.now();
      try {
        let sources = [];
        if (engineName === "bing-cn") sources = await tryBing(query, limit, {}, signal, cfg, cfg.bingDirectHost || "https://cn.bing.com/search", undefined, "zh-CN,zh;q=0.9", fetchImpl);
        else if (engineName === "bing-www") sources = await tryBing(query, limit, {}, signal, cfg, cfg.bingProxyHost || BING_URL, pa, "en-US,en;q=0.9", fetchImpl);
        else if (engineName === "baidu") sources = await searchBaidu(query, limit, {}, signal, cfg, fetchImpl);
        else if (engineName === "exa") sources = await searchExa(query, limit, {}, signal, cfg, pa, fetchImpl);
        else if (engineName === "tavily") sources = await searchTavily(query, limit, {}, signal, cfg, pa, fetchImpl);
        else if (engineName === "ddg") sources = await searchDdgLite(query, limit, {}, signal, cfg, pa, fetchImpl);
        else throw new Error(`unknown engine "${engineName}"`);
        const ms = Date.now() - t0;
        stats.recordSuccess(engineName, ms, sources.length);
        const viaProxy = engineName !== "bing-cn" && engineName !== "baidu" ? (pa ? maskProxyUrl(pa) : "direct") : "direct";
        return { engine: engineName, ok: sources.length > 0, count: sources.length, ms, viaProxy, sample: sources[0]?.url ?? null };
      } catch (e) {
        const ms = Date.now() - t0;
        stats.recordFailure(engineName, ms, e, { hasApiKey });
        return { engine: engineName, ok: false, count: 0, ms, error: describeError(e, secrets), errorClass: classifyEngineError(e, { hasApiKey }) };
      }
    },
    async search(request, signal) {
      const query = String(request?.query ?? "").trim();
      if (!query) throw new Error("smart-websearch: empty query");
      const limit = request?.maxResults > 0 ? request.maxResults : maxResults;
      const key = cacheKey(query, limit, request);
      if (cacheTtl > 0) {
        const hit = cache.get(key);
        if (hit && hit.expires > Date.now()) return { sources: hit.sources, truncated: false, cached: true };
      }

      if (!signal && inflight.has(key)) {
        const sources = await inflight.get(key);
        return { sources, truncated: false, deduplicated: true };
      }

      const promise = runSearch(query, limit, request, signal);
      if (!signal) inflight.set(key, promise);
      try {
        const sources = await promise;
        if (sources.length > 0 && cacheTtl > 0) {
          cache.set(key, { sources, expires: Date.now() + cacheTtl });
          if (cache.size > cacheMax) cache.delete(cache.keys().next().value);
        }
        return { sources, truncated: false };
      } finally {
        if (!signal) inflight.delete(key);
      }
    },
  };
}

/* ── Smart fetch provider ── */

function classifyContentType(ct) {
  const t = String(ct || "").toLowerCase();
  if (/html|xhtml/.test(t)) return "html";
  if (/markdown|^text\/|json|xml|javascript|csv/.test(t)) return "text";
  return undefined;
}

function parseCharset(contentType, rawBytes) {
  const m = /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType ?? "");
  if (m?.[1]) return m[1].trim().toLowerCase();
  if (rawBytes && rawBytes.length > 0) {
    const head = new TextDecoder("latin1").decode(rawBytes.subarray(0, 2048));
    const meta1 = /<meta[^>]+charset\s*=\s*["']?\s*([A-Za-z0-9_-]+)/i.exec(head);
    if (meta1?.[1]) return meta1[1].trim().toLowerCase();
    const meta2 = /<meta[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([A-Za-z0-9_-]+)/i.exec(head);
    if (meta2?.[1]) return meta2[1].trim().toLowerCase();
  }
  return "utf-8";
}

function decodeBodyBytes(bytes, contentType) {
  const charset = parseCharset(contentType, bytes);
  try {
    return new TextDecoder(charset, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

async function readCapped(res, maxBytes) {
  if (res.body === null) return { bytes: new Uint8Array(0), truncatedByBytes: false };
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  let truncatedByBytes = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.length > maxBytes) {
        chunks.push(value.subarray(0, maxBytes - total));
        total = maxBytes;
        truncatedByBytes = true;
        break;
      }
      chunks.push(value);
      total += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { bytes.set(c, off); off += c.length; }
  return { bytes, truncatedByBytes };
}

function isRetryableStatus(status) {
  return status === 403 || status === 429 || status === 502 || status === 503 || status === 504;
}

export function makeFetchProvider({ cfg, proxy = null, resolveProxy, ssrfGuard = true, fetchImpl }) {
  const getProxy = typeof resolveProxy === "function" ? resolveProxy : async () => ({ url: proxy || null });
  const allowedCidrs = Array.isArray(cfg.allowFakeIpCidrs) && cfg.allowFakeIpCidrs.length > 0
    ? cfg.allowFakeIpCidrs
    : DEFAULT_FAKE_IP_CIDRS;
  const fetchCache = new Map();
  const fetchInflight = new Map();
  const fetchCacheTtl = cfg.fetchCacheTtlMs > 0 ? cfg.fetchCacheTtlMs : 0;
  const fetchCacheMax = cfg.fetchCacheMaxEntries > 0 ? cfg.fetchCacheMaxEntries : 30;

  const performFetch = async (raw, u, signal) => {
    const proxyInfo = await getProxy();
    const pa = proxyInfo?.url || null;
    const domestic = isDomesticHost(u.hostname);
    const paths = domestic
      ? [{ useProxy: false }, ...(pa ? [{ useProxy: true }] : [])]
      : [...(pa ? [{ useProxy: true }] : []), { useProxy: false }];

    const errors = [];
    let fallbackResult = null;

    for (let i = 0; i < paths.length; i++) {
      const { useProxy } = paths[i];
      const hasNextPath = i + 1 < paths.length;
      const routeLabel = useProxy ? `proxy(${maskProxyUrl(pa)})` : "direct";
      const attemptTimeoutMs = hasNextPath ? Math.min(cfg.fetchTimeoutMs, 12000) : cfg.fetchTimeoutMs;

      for (let attempt = 0; attempt < 2; attempt++) {
        if (signal?.aborted) break;
        try {
          const res = await httpFetch(raw, {
            signal,
            timeoutMs: attemptTimeoutMs,
            proxy: useProxy ? pa : undefined,
            ssrfGuard,
            allowedCidrs,
            fetchImpl,
            headers: {
              "User-Agent": UA,
              "Accept-Language": ACCEPT_LANG,
              "Accept": "text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.8, application/json;q=0.8, text/plain;q=0.7, */*;q=0.5",
              "Sec-Fetch-Dest": "document",
              "Sec-Fetch-Mode": "navigate",
            },
          });
          const ct = res.headers.get("content-type");
          if (/application\/pdf/i.test(String(ct ?? ""))) {
            await res.body?.cancel?.().catch(() => {});
            throw new Error("unsupported content-type (application/pdf — binary PDF cannot be parsed as HTML/text directly)");
          }
          const kind = classifyContentType(ct);
          if (!kind) {
            await res.body?.cancel?.().catch(() => {});
            if (hasNextPath && isRetryableStatus(res.status)) {
              fallbackResult = fallbackResult ?? {
                url: res.url || raw,
                statusCode: res.status,
                body: { kind: "text", content: `HTTP ${res.status}` },
                truncated: false,
              };
              errors.push(`${routeLabel}: HTTP ${res.status}`);
              break;
            }
            throw new Error(`unsupported content-type (${ct || "none"})`);
          }
          const isMarkdown = /markdown/i.test(String(ct ?? ""));
          const { bytes, truncatedByBytes } = await readCapped(res, cfg.fetchMaxBytes);
          const decoded = stripLoneSurrogates(decodeBodyBytes(bytes, ct));

          // Content-negotiated Markdown: skip HTML pruning/SPA extraction and return clean text directly.
          if (isMarkdown) {
            const truncatedByChars = decoded.length > cfg.fetchMaxChars;
            const content = truncatedByChars ? safeSlice(decoded, cfg.fetchMaxChars) : decoded;
            const result = {
              url: res.url || raw,
              statusCode: res.status,
              body: { kind: "text", content },
              truncated: truncatedByBytes || truncatedByChars,
            };
            if (hasNextPath && isRetryableStatus(res.status)) {
              fallbackResult = result;
              errors.push(`${routeLabel}: HTTP ${res.status}`);
              break;
            }
            return result;
          }

          // SPA embedded-data recovery on full HTML before char cap (status < 400).
          if (kind === "html" && cfg.spaExtraction !== false && res.status < 400 && decoded.length > 5000) {
            const probe = decoded.length > 2000000 ? decoded.slice(0, 2000000) : decoded;
            const textLen = visibleTextLength(probe);
            const shell = textLen < 120 || (textLen < 3000 && hasEmbeddedMarkers(probe));
            if (shell) {
              const ex = extractEmbeddedData(decoded, { maxChars: cfg.spaMaxChars > 0 ? cfg.spaMaxChars : 40000 });
              if (ex.found) {
                const capped = ex.text.length > cfg.fetchMaxChars;
                const content = capped ? safeSlice(ex.text, cfg.fetchMaxChars) : ex.text;
                return { url: res.url || raw, statusCode: res.status, body: { kind: "text", content }, truncated: truncatedByBytes || capped };
              }
            }
          }

          const cleanedHtml = kind === "html" && cfg.boilerplatePruning !== false && res.status < 400
            ? pruneHtmlBoilerplate(decoded)
            : decoded;

          const truncatedByChars = cleanedHtml.length > cfg.fetchMaxChars;
          let content = truncatedByChars ? safeSlice(cleanedHtml, cfg.fetchMaxChars) : cleanedHtml;
          if (kind === "html" && content.length > 5000) {
            const textLen = visibleTextLength(content);
            if (textLen < 120) {
              content += `\n<p><em>[smart-webfetch: this page appears JavaScript-rendered; little static text was retrieved and no embedded JSON data was found. Try the site's docs/API or another source, or write a short temporary script (e.g. Python + requests) to probe its JSON API.]</em></p>`;
            }
          }

          const result = {
            url: res.url || raw,
            statusCode: res.status,
            body: { kind, content },
            truncated: truncatedByBytes || truncatedByChars,
          };

          if (hasNextPath && isRetryableStatus(res.status)) {
            fallbackResult = result;
            errors.push(`${routeLabel}: HTTP ${res.status}`);
            break;
          }
          return result;
        } catch (e) {
          if (isFatalValidationError(e)) throw e;
          const detail = describeError(e, [pa].filter(Boolean));
          const canRetry = attempt === 0 && !signal?.aborted && isTransientNetworkError(e);
          if (canRetry) {
            await new Promise((r) => setTimeout(r, 250));
            continue;
          }
          errors.push(`${routeLabel}: ${detail}`);
          break;
        }
      }
    }

    if (fallbackResult) return fallbackResult;
    throw new Error(`smart-webfetch: failed for ${raw} [${errors.join(" | ")}]`);
  };

  return {
    id: "smart-webfetch",
    title: "Smart WebFetch",
    description: "SSRF-guarded HTTP(S) fetch with HTTP/SOCKS5 proxy failover, Markdown negotiation, boilerplate pruning, SPA JSON recovery, and short cache.",
    available: () => true,
    ready: () => true,
    async fetch(request, signal) {
      const raw = String(request?.url ?? "");
      let u;
      try { u = new URL(raw); } catch { throw new Error("smart-webfetch: invalid URL"); }
      if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("smart-webfetch: only http/https URLs are supported");
      if (u.username || u.password) throw new Error("smart-webfetch: URLs with embedded credentials are not allowed");
      if (raw.length > 2048) throw new Error("smart-webfetch: URL exceeds 2048 characters");

      const cacheKey = stripTrackingParams(raw);
      if (fetchCacheTtl > 0 && !request?.bypassCache) {
        const hit = fetchCache.get(cacheKey);
        if (hit && hit.expires > Date.now()) return hit.result;
      }

      if (!signal && fetchInflight.has(cacheKey)) {
        return fetchInflight.get(cacheKey);
      }

      const promise = performFetch(raw, u, signal);
      if (!signal) fetchInflight.set(cacheKey, promise);
      try {
        const result = await promise;
        if (fetchCacheTtl > 0 && result.statusCode < 400) {
          fetchCache.set(cacheKey, { result, expires: Date.now() + fetchCacheTtl });
          if (fetchCache.size > fetchCacheMax) fetchCache.delete(fetchCache.keys().next().value);
        }
        return result;
      } finally {
        if (!signal) fetchInflight.delete(cacheKey);
      }
    },
  };
}
