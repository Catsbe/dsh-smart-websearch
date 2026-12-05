/**
 * Generic embedded-data extraction for JavaScript-rendered pages (SPA shells)
 * plus main-content boilerplate pruning for regular HTML pages.
 *
 * ZERO npm dependencies, deterministic, no browser and no LLM.
 * @license Apache-2.0
 */
import { safeSlice } from "./net.js";

/** Markers whose presence means "this HTML probably carries embedded JSON data". */
const MARKERS = [
  "__NEXT_DATA__",
  "self.__next_f",
  "__NUXT__",
  "__INITIAL_STATE__",
  "__PRELOADED_STATE__",
  "__APOLLO_STATE__",
  "application/ld+json",
  "application/json",
];

/** State-assignment patterns recovered with a balanced-bracket scan. */
const ASSIGNMENT_NAMES = [
  "window.__INITIAL_STATE__",
  "__INITIAL_STATE__",
  "window.__PRELOADED_STATE__",
  "__PRELOADED_STATE__",
  "window.__APOLLO_STATE__",
  "__APOLLO_STATE__",
  "window.__NUXT__",
  "__NUXT__",
  "window.__data",
];

export function hasEmbeddedMarkers(html) {
  return MARKERS.some((m) => html.includes(m));
}

/** Visible-text length after dropping scripts/styles/tags (the JS-shell heuristic). */
export function visibleTextLength(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim().length;
}

/** Extract the largest balanced `<tagName>...</tagName>` element (handles nested tags cleanly). */
function extractLargestBalancedTag(html, tagName) {
  const re = new RegExp(`<(/?)${tagName}\\b[^>]*>`, "gi");
  const stack = [];
  let best = null;
  let bestVis = 0;
  let m;
  while ((m = re.exec(html)) !== null) {
    const isClose = m[1] === "/";
    if (!isClose) {
      if (!m[0].endsWith("/>")) stack.push(m.index);
    } else if (stack.length > 0) {
      const start = stack.pop();
      if (stack.length === 0) {
        const block = html.slice(start, m.index + m[0].length);
        const vis = visibleTextLength(block);
        if (vis > bestVis) {
          bestVis = vis;
          best = block;
        }
      }
    }
  }
  return best ? { block: best, visible: bestVis } : null;
}

/**
 * Main-content HTML boilerplate pruning for documentation/article pages.
 * Strips scripts/styles/templates/svg/comments/long data URIs first, then extracts
 * balanced <main>/<article> (preserving <title>) or drops nav/footer/aside/chrome headers.
 */
export function pruneHtmlBoilerplate(html) {
  const raw = String(html ?? "");
  if (raw.length < 4000) return raw;
  const origVisible = visibleTextLength(raw);
  if (origVisible < 200) return raw;

  const titleMatch = raw.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const titleBlock = titleMatch && titleMatch[1].trim() ? `<title>${titleMatch[1].trim()}</title>\n` : "";

  let working = raw
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "")
    .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, "")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, "")
    .replace(/(src|href)\s*=\s*(["'])data:[^"']{512,}\2/gi, '$1=""');

  const mainPick = extractLargestBalancedTag(working, "main");
  const articlePick = extractLargestBalancedTag(working, "article");
  const best = mainPick && mainPick.visible >= 500
    ? mainPick
    : articlePick && (!mainPick || articlePick.visible >= mainPick.visible)
      ? articlePick
      : mainPick;

  if (best && best.visible >= 500 && best.visible >= origVisible * 0.25) {
    working = (titleBlock && !/<title\b/i.test(best.block) ? titleBlock : "") + best.block;
  } else {
    working = working.replace(/<header\b[^>]*>([\s\S]*?)<\/header>/gi, (full) => {
      return /<h1\b/i.test(full) || visibleTextLength(full) >= 400 ? full : "";
    });
  }

  working = working
    .replace(/<nav\b[^>]*>[\s\S]*?<\/nav>/gi, "")
    .replace(/<footer\b[^>]*>[\s\S]*?<\/footer>/gi, "")
    .replace(/<aside\b[^>]*>[\s\S]*?<\/aside>/gi, "");

  if (working.length < raw.length * 0.92 && visibleTextLength(working) >= Math.min(250, origVisible * 0.4)) {
    return working;
  }
  return raw;
}

/**
 * Scan one balanced JSON value starting at `start` ('{' or '[').
 * String/escape aware; counts both bracket kinds so nested arrays/objects work.
 * @returns {string|null} the raw JSON text, or null when unbalanced.
 */
function scanBalanced(text, start) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** <script type="application/(ld+)json"> and <script id="__NEXT_DATA__"> blocks. */
function extractScriptJson(html) {
  const blocks = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const attrs = m[1];
    const body = m[2].trim();
    if (!body || (body[0] !== "{" && body[0] !== "[")) continue;
    const isNextData = /id\s*=\s*["']__NEXT_DATA__["']/i.test(attrs);
    const isLd = /type\s*=\s*["']application\/ld\+json["']/i.test(attrs);
    const isJson = /type\s*=\s*["']application\/json["']/i.test(attrs);
    if (!isNextData && !isLd && !isJson) continue;
    try {
      blocks.push({ label: isNextData ? "__NEXT_DATA__" : isLd ? "JSON-LD" : "script-json", value: JSON.parse(body) });
    } catch { /* not valid JSON — skip */ }
    if (blocks.length >= 40) break;
  }
  return blocks;
}

/**
 * Next.js App Router flight payload: concatenate every self.__next_f.push([1,"…"])
 * chunk, unescape, then keep the rows whose body is pure JSON (id:{…} / id:[…]).
 */
function extractNextFlight(html) {
  let flight = "";
  const patterns = [
    /self\.__next_f\.push\(\s*\[\s*1\s*,\s*"((?:[^"\\]|\\.)*)"\s*\]\s*\)/g,
    /self\.__next_f\.push\(\s*\[\s*1\s*,\s*'((?:[^'\\]|\\.)*)'\s*\]\s*\)/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(html)) !== null) {
      try {
        const body = re === patterns[0] ? m[1] : m[1].replace(/\\'/g, "'").replace(/"/g, '\\"');
        flight += JSON.parse(`"${body}"`);
      } catch { /* malformed chunk — skip */ }
    }
  }
  if (!flight) return [];
  const blocks = [];
  for (const row of flight.split("\n")) {
    const i = row.indexOf(":");
    if (i <= 0 || i > 12) continue;
    if (!/^[0-9a-f]+$/i.test(row.slice(0, i))) continue;
    const body = row.slice(i + 1);
    if (body[0] !== "{" && body[0] !== "[") continue;
    try {
      const value = JSON.parse(body);
      if (JSON.stringify(value).length < 40) continue;
      blocks.push({ label: `next-flight:${row.slice(0, i)}`, value });
    } catch { /* row is not pure JSON — skip */ }
    if (blocks.length >= 200) break;
  }
  return blocks;
}

/** window.__INITIAL_STATE__ = {…} style assignments (Redux/Apollo/Nuxt/data). */
function extractAssignments(html) {
  const blocks = [];
  for (const name of ASSIGNMENT_NAMES) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`${escaped}\\s*[:=]\\s*`, "g");
    let m;
    while ((m = re.exec(html)) !== null) {
      let i = m.index + m[0].length;
      while (i < html.length && /\s/.test(html[i])) i++;
      if (html[i] !== "{" && html[i] !== "[") continue;
      const raw = scanBalanced(html, i);
      if (!raw) continue;
      try {
        blocks.push({ label: name.replace(/^window\./, ""), value: JSON.parse(raw) });
      } catch { /* not strict JSON (JS object literal) — skip */ }
      if (blocks.length >= 40) break;
    }
  }
  return blocks;
}

/** Same-origin API endpoints mentioned in the HTML/scripts (fetch-next hints). */
function extractApiHints(html) {
  const re = /["'](\/api\/[^"'\s<>\\]{3,160}|https?:\/\/[^"'\s<>\\]*\/api\/[^"'\s<>\\]{3,160})["']/g;
  const seen = new Set();
  let m;
  while ((m = re.exec(html)) !== null && seen.size < 10) seen.add(m[1]);
  return [...seen];
}

const BUSINESS_KEYS_RE = /"(?:price|prices|title|name|content|description|summary|items|results|offers|products|article|author|published|specs|tier|plans|models|pricing)"/gi;
const NOISE_KEYS_RE = /"(?:translations|locale|messages|routes|svg|stroke|fill|className|tailwind|theme|palette|breakpoints)"/i;
const SVG_PATH_RE = /"d"\s*:\s*"M[\d\s.,-]{80,}"/i;

/* ── Body-first selection for SPA state dumps (__NEXT_DATA__ / Redux / Nuxt) ── */

/**
 * Keys whose string value can be the article body (case-insensitive; container keys keep descending).
 * `plain` / `html` / `raw` / `richtext` / `articlebody` … cover the common shape where the real prose
 * sits next to a block-array `content` (Tencent Cloud: `articleInfo.plain`).
 */
const CONTENT_KEYS = new Set([
  "content", "article", "body", "markdown", "md", "text", "description", "summary",
  "articleinfo", "detail", "post", "data",
  "plain", "html", "raw", "richtext", "bodyhtml", "contenthtml", "articlebody", "postbody",
]);

/**
 * Subtrees that are navigation / ad / SEO / session / build noise (exact key match, case-insensitive).
 * `fallback` is deliberately NOT listed: it is where Next.js caches API responses, so product
 * prices / offers living under `pageProps.fallback` must survive on the no-body path.
 */
const NOISE_KEYS = new Set([
  "navlist", "menulist", "activity-popup", "header-advertisement", "textlink",
  "rbconfig", "versionupdatetiplist", "globalannounce", "tdk", "meta", "session",
  "link", "ugc404urls", "cssname", "pvid", "clientip", "buildid", "assetprefix",
  "isfallback", "gssp", "appgip", "scriptloader", "query", "page", "__n_ssp",
  "ismobile", "issupportwebp", "currentdomain", "baseurl", "reqid", "platform",
  "env", "sourcedetail",
]);

/** Block-array element fields whose text is joined into one body candidate. */
const BLOCK_TEXT_FIELDS = ["text", "content", "value"];

/** Short high-signal scalars worth keeping next to the body. */
const META_KEYS = new Set([
  "title", "summary", "description", "nickname", "authorname", "author", "username",
  "publishtime", "publishedtime", "publishedat", "createtime", "createdat",
  "datepublished", "pubdate", "updatetime", "updatedat",
]);

/** Block labels shaped like a Next/Redux/Nuxt state dump (worth body-first extraction). */
const STATE_LABELS = new Set([
  "__NEXT_DATA__", "__INITIAL_STATE__", "__PRELOADED_STATE__", "__APOLLO_STATE__",
  "__NUXT__", "__data",
]);

const MAX_SCAN_DEPTH = 12;
const MAX_SCAN_NODES = 200000;
const MAX_NOISE_DEPTH = 24;
/** Below this a "body" candidate is not worth replacing the whole state dump with. */
const MIN_CONTENT_CHARS = 200;
/** Small state dumps are not worth the risk of guessing the body wrong. */
const MIN_STATE_JSON_CHARS = 8000;
/** A candidate smaller than this share of the state JSON is a snippet, not the article. */
const MIN_CONTENT_RATIO = 0.05;
const MAX_JOINED_CANDIDATE_CHARS = 200000;
const MAX_META_FIELDS = 6;
const MAX_META_VALUE_CHARS = 200;
/** Structured-data appendix: strings longer than this are replaced by a placeholder. */
const STRUCT_STRING_LIMIT = 200;
const STRUCT_MAX_CHARS = 2000;
const STRUCT_MAX_ENTRIES = 40;
/** Keys that mark a subtree as real business data, even when it sits under a noise key. */
const STRUCT_KEYS_RE = /^(price|prices|offer|offers|spec|specs|sku|skus|stock|rating|ratings|review|reviews|variant|variants|attribute|attributes|product|products|plan|plans|tier|tiers)$/i;
/** If denoising would leave less than this share of the state JSON, keep the raw JSON instead. */
const MIN_DENOISED_RATIO = 0.05;

/** True when the subtree carries real business data (price / offers / specs / …). */
function containsStructuredData(value) {
  let budget = MAX_SCAN_NODES;
  const walk = (node, depth) => {
    if (budget <= 0 || depth > MAX_SCAN_DEPTH || node === null || typeof node !== "object") return false;
    budget--;
    if (Array.isArray(node)) {
      for (const item of node) if (walk(item, depth + 1)) return true;
      return false;
    }
    for (const key of Object.keys(node)) {
      if (STRUCT_KEYS_RE.test(key)) return true;
      if (walk(node[key], depth + 1)) return true;
    }
    return false;
  };
  return walk(value, 0);
}

const BASE64_CHARS_RE = /^[A-Za-z0-9+/=\s]+$/;
const SPACE_SEPARATED_WORDS_RE = /[A-Za-z]{2,} +[A-Za-z]{2,}/;

/** data: URIs and long base64 blobs are never article prose. */
function isJunkCandidate(text) {
  if (/^\s*data:/i.test(text)) return true;
  return text.length >= 500 && BASE64_CHARS_RE.test(text) && !SPACE_SEPARATED_WORDS_RE.test(text);
}

/**
 * Join a block array (`[{text|content|value: "…"}, …]`) into a single body candidate.
 * Only fires when a content key's value IS an array — an object wrapper such as
 * `content: { blocks: [...] }` is left to the normal key scan.
 */
function joinBlockTexts(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return "";
  const parts = [];
  let total = 0;
  for (const item of arr) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    let piece = "";
    for (const field of BLOCK_TEXT_FIELDS) {
      const v = item[field];
      if (typeof v === "string" && v) { piece = v; break; }
    }
    if (!piece) continue;
    parts.push(piece);
    total += piece.length + 1;
    if (total >= MAX_JOINED_CANDIDATE_CHARS) break;
  }
  return parts.length ? safeSlice(parts.join("\n"), MAX_JOINED_CANDIDATE_CHARS) : "";
}

/**
 * Find the longest valid body string, descending through every non-noise branch up to MAX_SCAN_DEPTH
 * (so `props.pageProps.fallback[…].articleInfo.plain` is reachable). Noise subtrees are never
 * descended into, so an advertisement's `content` can never beat the real body.
 * @returns {{text: string, path: (string|number)[]|null}}
 */
function findBestContent(value) {
  let best = { text: "", path: null };
  const stack = [];
  let budget = MAX_SCAN_NODES;
  const consider = (text, key) => {
    if (typeof text !== "string" || text.length <= best.text.length) return;
    if (isJunkCandidate(text)) return;
    best = { text, path: stack.concat(key) };
  };
  const walk = (node, depth) => {
    if (budget <= 0 || depth > MAX_SCAN_DEPTH || node === null || typeof node !== "object") return;
    budget--;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        stack.push(i);
        walk(node[i], depth + 1);
        stack.pop();
      }
      return;
    }
    for (const key of Object.keys(node)) {
      const lower = key.toLowerCase();
      const child = node[key];
      // Noise subtrees are skipped, unless they carry structured data (the body may be buried there).
      if (NOISE_KEYS.has(lower) && !containsStructuredData(child)) continue;
      if (CONTENT_KEYS.has(lower)) {
        if (typeof child === "string") consider(child, key);
        else if (Array.isArray(child)) consider(joinBlockTexts(child), key);
      }
      stack.push(key);
      walk(child, depth + 1);
      stack.pop();
    }
  };
  walk(value, 0);
  return best;
}

/** Short scalars (title / author / publish time) around the node holding the body, nearest first. */
function collectMetaFields(root, path) {
  const out = [];
  const seen = new Set();
  const push = (key, val) => {
    if (typeof val !== "string" && typeof val !== "number") return;
    const v = String(val).trim();
    if (!v || v.length > MAX_META_VALUE_CHARS) return;
    const id = `${key.toLowerCase()}\u0000${v}`;
    if (seen.has(id)) return;
    seen.add(id);
    out.push({ key, value: v });
  };
  const scanOwn = (node) => {
    if (node === null || typeof node !== "object" || Array.isArray(node)) return;
    for (const key of Object.keys(node)) {
      if (META_KEYS.has(key.toLowerCase())) push(key, node[key]);
    }
  };
  const chain = [root];
  let node = root;
  for (const step of path ?? []) {
    if (node === null || typeof node !== "object") break;
    node = node[step];
    chain.push(node);
  }
  for (let i = chain.length - 1; i >= 0 && out.length < MAX_META_FIELDS; i--) {
    const n = chain[i];
    scanOwn(n);
    if (n === null || typeof n !== "object" || Array.isArray(n)) continue;
    for (const key of Object.keys(n)) {
      if (NOISE_KEYS.has(key.toLowerCase())) continue;
      const child = n[key];
      if (child !== null && typeof child === "object" && !Array.isArray(child)) scanOwn(child);
    }
  }
  return out.slice(0, MAX_META_FIELDS);
}

/**
 * Recursively drop blacklisted noise subtrees (values may be objects / arrays / strings).
 * A noise subtree that carries structured data (price / offers / specs …) is kept — otherwise a
 * generic key such as `page` / `meta` / `query` would silently delete real business fields.
 */
function stripNoiseKeys(value, depth = 0) {
  if (depth > MAX_NOISE_DEPTH || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => stripNoiseKeys(item, depth + 1));
  const out = {};
  for (const key of Object.keys(value)) {
    const child = value[key];
    if (NOISE_KEYS.has(key.toLowerCase()) && !containsStructuredData(child)) continue;
    out[key] = stripNoiseKeys(child, depth + 1);
  }
  return out;
}

/** Replace strings longer than STRUCT_STRING_LIMIT with a `…<N chars>` placeholder. */
function shrinkLongStrings(node, depth) {
  if (typeof node === "string") {
    return node.length > STRUCT_STRING_LIMIT ? `…<${node.length} chars>` : node;
  }
  if (depth > MAX_NOISE_DEPTH || node === null || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map((item) => shrinkLongStrings(item, depth + 1));
  const out = {};
  for (const key of Object.keys(node)) out[key] = shrinkLongStrings(node[key], depth + 1);
  return out;
}

/**
 * Collect `dot.path: value` entries for every structured key (price / offers / specs / …).
 * A hit takes the whole subtree and stops descending there, so nothing is collected twice.
 */
function collectStructuredEntries(value) {
  const out = {};
  let count = 0;
  const walk = (node, depth, path) => {
    if (count >= STRUCT_MAX_ENTRIES || depth > MAX_NOISE_DEPTH || node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length && count < STRUCT_MAX_ENTRIES; i++) {
        walk(node[i], depth + 1, path ? `${path}.${i}` : String(i));
      }
      return;
    }
    for (const key of Object.keys(node)) {
      if (count >= STRUCT_MAX_ENTRIES) return;
      const next = path ? `${path}.${key}` : key;
      if (STRUCT_KEYS_RE.test(key)) {
        out[next] = shrinkLongStrings(node[key], 0);
        count++;
        continue;
      }
      walk(node[key], depth + 1, next);
    }
  };
  walk(value, 0, "");
  return out;
}

/**
 * Key-extracted structured appendix: keeps price / offers / specs next to the body regardless of how
 * much unrelated data precedes them. Returns "" when nothing structured exists (no skeleton fallback).
 */
function buildStructuredAppendix(value) {
  const entries = collectStructuredEntries(stripNoiseKeys(value));
  if (Object.keys(entries).length === 0) return "";
  try { return JSON.stringify(entries); } catch { return ""; }
}

/**
 * Prioritize business-data blocks over UI/routing/i18n/SVG metadata within budget.
 */
function scoreBlock(label, text) {
  let score = Math.log10(Math.max(10, text.length)) * 100;
  const sample = text.slice(0, 6000);
  const bizHits = new Set((sample.match(BUSINESS_KEYS_RE) ?? []).map((k) => k.toLowerCase()));
  score += Math.min(bizHits.size, 8) * 45;
  if (label === "JSON-LD") score += 90;
  else if (label === "__NEXT_DATA__") score += 60;
  if (bizHits.size === 0 && NOISE_KEYS_RE.test(sample.slice(0, 2000))) score -= 220;
  if (SVG_PATH_RE.test(sample)) score -= 250;
  return score;
}

/**
 * Recover embedded JSON data from a JS-shell page.
 * @param {string} html full decoded HTML (not char-capped).
 * @param {{maxChars?: number}} opts total output budget (default 40000 chars).
 * @returns {{found: boolean, text: string, blockCount: number, omitted: number, apiHints: string[]}}
 */
export function extractEmbeddedData(html, { maxChars = 40000 } = {}) {
  const apiHints = extractApiHints(html);
  const raw = [...extractScriptJson(html), ...extractNextFlight(html), ...extractAssignments(html)];
  const seen = new Set();
  const uniq = [];
  for (const b of raw) {
    let rawText;
    try { rawText = JSON.stringify(b.value); } catch { continue; }
    if (!rawText || seen.has(rawText)) continue;
    seen.add(rawText);

    // Only Next/Redux/Nuxt-shaped state dumps get body-first treatment; JSON-LD / script-json /
    // next-flight blocks keep the original raw-JSON behavior untouched.
    const isState = STATE_LABELS.has(b.label);
    const entry = { label: b.label, text: rawText, content: "", meta: [], structured: "" };
    if (isState) {
      const pick = findBestContent(b.value);
      const bodyFirst = pick.text.length >= MIN_CONTENT_CHARS
        && rawText.length >= MIN_STATE_JSON_CHARS
        && pick.text.length >= rawText.length * MIN_CONTENT_RATIO;
      if (bodyFirst) {
        entry.content = pick.text;
        entry.meta = collectMetaFields(b.value, pick.path);
        entry.structured = buildStructuredAppendix(b.value);
      } else {
        // Safety net: never let denoising degrade a block into an (almost) empty shell.
        try {
          const denoised = JSON.stringify(stripNoiseKeys(b.value));
          entry.text = denoised.length < rawText.length * MIN_DENOISED_RATIO ? rawText : denoised;
        } catch { entry.text = rawText; }
      }
    }
    entry.score = scoreBlock(b.label, entry.text) + (entry.content ? 300 : 0);
    uniq.push(entry);
  }
  uniq.sort((a, b) => (b.score - a.score) || (b.text.length - a.text.length));
  if (uniq.length === 0) return { found: false, text: "", blockCount: 0, omitted: 0, apiHints };

  const parts = [];
  let used = 0;
  let omitted = 0;
  for (const b of uniq) {
    if (b.content) {
      const header = `\n=== ${b.label} (body-first: ${b.content.length} chars of body from ${b.text.length} chars of state JSON) ===\n`;
      const room = maxChars - used - header.length;
      if (room <= 40) { omitted++; continue; }
      let body = b.content;
      let suffix = "";
      if (body.length > room) {
        const sliced = safeSlice(body, room);
        suffix = `…[truncated, ${body.length - sliced.length} chars omitted]`;
        body = sliced;
      }
      let chunk = header + body + suffix;
      for (const m of b.meta) {
        if (m.value.length >= 8 && b.content.includes(m.value)) continue;
        const line = `\n[${m.key}] ${m.value}`;
        if (used + chunk.length + line.length > maxChars - 20) break;
        chunk += line;
      }
      if (b.structured) {
        const sHeader = `\n=== ${b.label} structured data (strings >${STRUCT_STRING_LIMIT} chars omitted) ===\n`;
        const available = maxChars - used - chunk.length - sHeader.length - 20;
        if (available > 0) {
          const cap = Math.min(STRUCT_MAX_CHARS - sHeader.length, available);
          let sBody = b.structured;
          let sSuffix = "";
          if (sBody.length > cap) {
            sBody = safeSlice(sBody, cap);
            sSuffix = "…[truncated]";
          }
          chunk += sHeader + sBody + sSuffix;
        }
      }
      parts.push(chunk);
      used += chunk.length;
      continue;
    }
    const header = `\n=== ${b.label} (${b.text.length} chars) ===\n`;
    const room = maxChars - used - header.length;
    if (room <= 200) { omitted++; continue; }
    let body = b.text;
    if (body.length > room) {
      const sliced = safeSlice(body, room);
      body = `${sliced}…[truncated, ${b.text.length - sliced.length} chars omitted]`;
    }
    parts.push(header + body);
    used += header.length + body.length;
  }
  const kinds = [...new Set(uniq.map((b) => b.label.split(":")[0]))].join(", ");
  let text = `[smart-webfetch: this page is JavaScript-rendered; recovered its embedded JSON data without a browser. Sources: ${kinds}. Highest-signal blocks first.]`;
  text += parts.join("");
  if (omitted > 0) text += `\n[${omitted} smaller/lower-signal block(s) omitted by the output budget.]`;
  if (apiHints.length > 0) text += `\n[API endpoints seen in scripts: ${apiHints.join(" , ")}]`;
  text += "\n[If this data is insufficient, write a short temporary script (e.g. Python + requests) to call the site's JSON API directly, or try another source.]";
  return { found: true, text, blockCount: uniq.length, omitted, apiHints };
}
