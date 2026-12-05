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

/** Prioritize business-data blocks over UI/routing/i18n/SVG metadata within budget. */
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
    let text;
    try { text = JSON.stringify(b.value); } catch { continue; }
    if (!text || seen.has(text)) continue;
    seen.add(text);
    uniq.push({ label: b.label, text, score: scoreBlock(b.label, text) });
  }
  uniq.sort((a, b) => (b.score - a.score) || (b.text.length - a.text.length));
  if (uniq.length === 0) return { found: false, text: "", blockCount: 0, omitted: 0, apiHints };

  const parts = [];
  let used = 0;
  let omitted = 0;
  for (const b of uniq) {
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
