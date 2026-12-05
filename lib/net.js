/**
 * Unified network, proxy (HTTP/HTTPS CONNECT + SOCKS5), SSRF guard,
 * safe UTF-16 truncation, URL normalization, and secret redaction.
 *
 * ZERO npm dependencies — Node.js >= 22.19 built-ins only.
 * @license Apache-2.0
 */
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import zlib from "node:zlib";
import dns from "node:dns";
import { PassThrough, Readable } from "node:stream";

export const DEFAULT_FAKE_IP_CIDRS = ["198.18.0.0/15"];

/* ── Safe UTF-16 text & URL normalization ── */

const SURROGATE_RE = /[\ud800-\udfff]/;

/** Replace unpaired UTF-16 surrogates with U+FFFD so upstream JSON serialization never breaks. */
export function stripLoneSurrogates(text) {
  const s = String(text ?? "");
  if (!SURROGATE_RE.test(s)) return s;
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += s[i] + s[i + 1];
        i++;
      } else {
        out += "\uFFFD";
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += "\uFFFD";
    } else {
      out += s[i];
    }
  }
  return out;
}

/** Slice text to at most `maxChars` code units without splitting a UTF-16 surrogate pair. */
export function safeSlice(text, maxChars) {
  const s = String(text ?? "");
  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
  if (s.length <= maxChars) return stripLoneSurrogates(s);
  let cut = Math.floor(maxChars);
  const last = s.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return stripLoneSurrogates(s.slice(0, cut));
}

const TRACKING_EXACT = new Set([
  "gclid", "fbclid", "msclkid", "dclid", "yclid", "mc_cid", "mc_eid",
  "igshid", "spm", "spm_id_from", "vd_source", "share_source",
  "share_medium", "share_from", "share_token", "_hsenc", "_hsmi",
  "trk", "ref_src", "ref_url",
]);

/** Remove well-known analytics/tracking query parameters while preserving functional ones. */
export function stripTrackingParams(urlStr) {
  const raw = String(urlStr ?? "").trim();
  if (!raw) return raw;
  try {
    const u = new URL(raw);
    const keys = [...u.searchParams.keys()];
    let changed = false;
    for (const k of keys) {
      const low = k.toLowerCase();
      if (low.startsWith("utm_") || TRACKING_EXACT.has(low)) {
        u.searchParams.delete(k);
        changed = true;
      }
    }
    return changed ? u.toString() : raw;
  } catch {
    return raw;
  }
}

/** Normalize URL for cache keys and cross-engine deduplication. */
export function normalizeUrlForDedupe(urlStr) {
  const stripped = stripTrackingParams(urlStr);
  try {
    const u = new URL(stripped);
    u.hostname = u.hostname.toLowerCase();
    if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, "") || "/";
    return u.toString();
  } catch {
    return stripped;
  }
}

const STOP_WORDS = new Set([
  "what", "is", "are", "the", "a", "an", "of", "to", "in", "on", "for", "and", "or",
  "how", "why", "when", "where", "who", "which", "does", "do", "did", "can", "could",
  "with", "this", "that", "it", "as", "at", "by", "from", "be", "been", "was", "were",
  "i", "you", "we", "they", "he", "she", "my", "your", "their", "its", "not", "no", "yes", "vs", "via",
]);

/** Tokenize query into CJK bigrams + >=2-char non-stopword ASCII tokens. */
export function queryOverlapTokens(query) {
  const tokens = new Set();
  for (const run of String(query ?? "").match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 2) tokens.add(run);
    for (let i = 0; i + 1 < run.length; i++) tokens.add(run.slice(i, i + 2));
  }
  for (const word of String(query ?? "").toLowerCase().split(/[^a-z0-9]+/)) {
    if (word.length >= 2 && !STOP_WORDS.has(word)) tokens.add(word);
  }
  return [...tokens];
}

/** Similarity between two queries (handles Chinese bigrams and English terms uniformly). */
export function querySimilarity(a, b) {
  const A = new Set(queryOverlapTokens(a));
  const B = new Set(queryOverlapTokens(b));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / Math.max(A.size, B.size);
}

/** Mask embedded username/password in a proxy URL while keeping protocol, host, and port intact. */
export function maskProxyUrl(proxyUrl) {
  const raw = String(proxyUrl ?? "").trim();
  if (!raw) return raw;
  try {
    const u = new URL(raw);
    if (!u.username && !u.password) return raw;
    u.username = "***";
    u.password = "";
    return u.toString().replace(/\/+$/, "");
  } catch {
    return raw.replace(/((?:https?|socks5h?|socks):\/\/)[^@/\s]+@/gi, "$1***@");
  }
}

/** Redact secrets (explicit values >= 6 chars, URL userinfo, plus common token patterns). */
export function redactSecrets(text, secrets = []) {
  let out = String(text ?? "");
  if (!out) return out;
  for (const s of secrets) {
    const val = String(s ?? "").trim();
    if (val.length >= 6) out = out.split(val).join("***");
  }
  out = out
    .replace(/((?:https?|socks5h?|socks):\/\/)[^:@/\s]+(?::[^@/\s]*)?@/gi, "$1***@")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 ***")
    .replace(/\b(sk|pk|ak|tvly|exa)-[A-Za-z0-9_-]{6,}/gi, "***")
    .replace(/([?&](?:api_?key|key|token|access_token|secret)=)[^&#\s]+/gi, "$1***")
    .replace(/((?:x-api-key|authorization|api_?key|secret_?key)\s*[:=]\s*["']?)[^\s"',;]{6,}/gi, "$1***");
  return out;
}

/* ── Error formatting & classification ── */

export function describeError(err, secrets = []) {
  if (!err) return "unknown error";
  const msg = err instanceof Error ? err.message : String(err);
  const parts = [msg];
  let cur = err instanceof Error ? err.cause : undefined;
  let depth = 0;
  while (cur && depth < 3) {
    const code = cur.code ? `${cur.code}: ` : "";
    const cm = cur instanceof Error ? cur.message : String(cur);
    if (cm && !parts.includes(cm)) parts.push(`${code}${cm}`);
    else if (cur.code && !parts.join(" ").includes(cur.code)) parts.push(String(cur.code));
    cur = cur instanceof Error ? cur.cause : undefined;
    depth++;
  }
  return redactSecrets(parts.join(" <- "), secrets);
}

export function isTransientNetworkError(err) {
  const full = describeError(err).toUpperCase();
  if (/SSRF BLOCKED|ECONNREFUSED/.test(full)) return false;
  return /ECONNRESET|ETIMEDOUT|EAI_AGAIN|EPIPE|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|SOCKET HANG UP|FETCH FAILED|PREMATURE|TIMED OUT|\bHTTP (429|502|503|504)\b/.test(full);
}

export function isFatalValidationError(err) {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /SSRF blocked|invalid URL|only http\/https|embedded credentials|exceeds 2048/i.test(msg);
}

/**
 * Classify an engine failure into cooldown/retry buckets.
 * Keyless engines (hasApiKey=false) classify HTTP 403 as "bot-wall" (short cooldown)
 * rather than permanent session-wide "auth" lock.
 */
export function classifyEngineError(err, { hasApiKey = false } = {}) {
  const msg = describeError(err);
  if (/bot-wall|captcha|wappass|安全验证|anomaly|unusual traffic|robot check|human verification|\bHTTP 202\b/i.test(msg)) {
    return "bot-wall";
  }
  if (/\bHTTP 403\b/i.test(msg) && (!hasApiKey || /without an api key|vpn|proxy|cloudflare|blocked|bot/i.test(msg))) {
    return "bot-wall";
  }
  if (/\bHTTP 401\b|invalid api key|unauthorized|authentication failed/i.test(msg) || (hasApiKey && /\bHTTP 403\b/i.test(msg))) {
    return "auth";
  }
  if (/\bHTTP 402\b|quota|credits|billing|payment required|no_more_credits/i.test(msg)) {
    return "quota";
  }
  if (/returned 0|no results|irrelevant|\bempty\b/i.test(msg)) {
    return "empty";
  }
  if (/\bHTTP (429|500|502|503|504)\b|rate[- ]?limit|timed?\s*out|abort|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|EPIPE|SOCKET HANG UP|FETCH FAILED|PREMATURE/i.test(msg)) {
    return "transient";
  }
  return "unknown";
}

/* ── SSRF Guard (IPv4 + normalized IPv6 + embedded IPv4 tunnels) ── */

function ipv4Parts(address) {
  const parts = String(address).split(".").map((p) => Number(p));
  return parts.length === 4 && parts.every((p) => Number.isInteger(p) && p >= 0 && p <= 255) ? parts : null;
}

function isHardBlockedIPv4(address) {
  const parts = ipv4Parts(address);
  if (!parts) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return a >= 224;
}

function isPublicIPv4(address) {
  if (isHardBlockedIPv4(address)) return false;
  const [a, b, c] = ipv4Parts(address);
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

/** Parse any valid IPv6 literal (with optional :: and embedded IPv4) into 16 raw bytes. */
function parseIPv6Bytes(address) {
  const clean = String(address ?? "").split("%")[0].toLowerCase();
  if (net.isIP(clean) !== 6) return null;

  let working = clean;
  let embedded = null;
  const lastColon = working.lastIndexOf(":");
  if (lastColon >= 0 && working.slice(lastColon + 1).includes(".")) {
    embedded = ipv4Parts(working.slice(lastColon + 1));
    if (!embedded) return null;
    working = lastColon > 0 && working[lastColon - 1] === ":"
      ? working.slice(0, lastColon + 1)
      : working.slice(0, lastColon);
  }

  const targetWords = embedded ? 6 : 8;
  const halves = working.split("::");
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const totalProvided = left.length + right.length;
  if (halves.length === 1 && totalProvided !== targetWords) return null;
  if (halves.length === 2 && totalProvided > targetWords) return null;

  const zeros = halves.length === 2 ? new Array(targetWords - totalProvided).fill("0") : [];
  const words = [...left, ...zeros, ...right];
  if (words.length !== targetWords) return null;

  const bytes = new Uint8Array(16);
  for (let i = 0; i < words.length; i++) {
    const val = Number.parseInt(words[i], 16);
    if (!Number.isInteger(val) || val < 0 || val > 0xffff) return null;
    bytes[i * 2] = (val >> 8) & 0xff;
    bytes[i * 2 + 1] = val & 0xff;
  }
  if (embedded) {
    bytes[12] = embedded[0];
    bytes[13] = embedded[1];
    bytes[14] = embedded[2];
    bytes[15] = embedded[3];
  }
  return bytes;
}

function bytesToIPv4(bytes, offset) {
  return `${bytes[offset]}.${bytes[offset + 1]}.${bytes[offset + 2]}.${bytes[offset + 3]}`;
}

const NON_PUBLIC_V6 = (() => {
  const bl = new net.BlockList();
  bl.addSubnet("::", 96, "ipv6");          // ::, ::1, IPv4-compatible ::/96
  bl.addSubnet("::ffff:0:0", 96, "ipv6");  // IPv4-mapped (delegated to isPublicIPv4)
  bl.addSubnet("::ffff:0:0:0", 96, "ipv6"); // IPv4-translated (SIIT, RFC 2765 / RFC 6890)
  bl.addSubnet("64:ff9b::", 96, "ipv6");   // NAT64 well-known
  bl.addSubnet("64:ff9b:1::", 48, "ipv6"); // NAT64 local-use
  bl.addSubnet("100::", 64, "ipv6");       // Discard-Only
  bl.addSubnet("2001::", 32, "ipv6");      // Teredo
  bl.addSubnet("2001:2::", 48, "ipv6");    // Benchmarking
  bl.addSubnet("2001:db8::", 32, "ipv6");  // Documentation
  bl.addSubnet("2002::", 16, "ipv6");      // 6to4
  bl.addSubnet("fc00::", 7, "ipv6");       // ULA
  bl.addSubnet("fe80::", 10, "ipv6");      // Link-local
  bl.addSubnet("fec0::", 10, "ipv6");      // Deprecated site-local
  bl.addSubnet("ff00::", 8, "ipv6");       // Multicast
  return bl;
})();

function isHardBlockedIPv6(address) {
  const b = parseIPv6Bytes(address);
  if (!b) return true;
  const allZeroPrefix10 = b.slice(0, 10).every((x) => x === 0);
  // ::/96 (::, ::1, IPv4-compatible)
  if (allZeroPrefix10 && b[10] === 0 && b[11] === 0) {
    const tail = bytesToIPv4(b, 12);
    if (tail === "0.0.0.0" || tail === "0.0.0.1") return true;
    return isHardBlockedIPv4(tail);
  }
  // ::ffff:0:0/96 (IPv4-mapped)
  if (allZeroPrefix10 && b[10] === 0xff && b[11] === 0xff) {
    return isHardBlockedIPv4(bytesToIPv4(b, 12));
  }
  // ::ffff:0:0:0/96 (SIIT IPv4-translated, RFC 2765 / RFC 6890)
  if (b.slice(0, 8).every((x) => x === 0) && b[8] === 0xff && b[9] === 0xff && b[10] === 0 && b[11] === 0) {
    return isHardBlockedIPv4(bytesToIPv4(b, 12));
  }
  // 64:ff9b::/96 (NAT64 well-known)
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b.slice(4, 12).every((x) => x === 0)) {
    return isHardBlockedIPv4(bytesToIPv4(b, 12));
  }
  // 64:ff9b:1::/48 (NAT64 local-use)
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b[4] === 0 && b[5] === 1) {
    return isHardBlockedIPv4(bytesToIPv4(b, 12));
  }
  // 2002::/16 (6to4 embeds IPv4 in bytes 2..5)
  if (b[0] === 0x20 && b[1] === 0x02) {
    return isHardBlockedIPv4(bytesToIPv4(b, 2));
  }
  // fe80::/10 link-local, fec0::/10 site-local, ff00::/8 multicast
  if (b[0] === 0xfe && (b[1] & 0x80) === 0x80) return true;
  if (b[0] === 0xff) return true;
  return false;
}

function isHardBlocked(address) {
  const family = net.isIP(address);
  if (family === 4) return isHardBlockedIPv4(address);
  if (family === 6) return isHardBlockedIPv6(address);
  return true;
}

function isPublicIPv6(address) {
  const b = parseIPv6Bytes(address);
  if (!b) return false;
  if (isHardBlockedIPv6(address)) return false;
  const allZeroPrefix10 = b.slice(0, 10).every((x) => x === 0);
  if (allZeroPrefix10 && b[10] === 0xff && b[11] === 0xff) {
    return isPublicIPv4(bytesToIPv4(b, 12));
  }
  return !NON_PUBLIC_V6.check(address, "ipv6");
}

function buildAllowedList(cidrs) {
  const list = new net.BlockList();
  for (const raw of Array.isArray(cidrs) ? cidrs : []) {
    const text = String(raw ?? "").trim();
    if (!text) continue;
    const slash = text.lastIndexOf("/");
    const addr = slash >= 0 ? text.slice(0, slash) : text;
    const family = net.isIP(addr);
    if (!family) continue;
    const max = family === 4 ? 32 : 128;
    const prefix = slash >= 0 ? Number(text.slice(slash + 1)) : max;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > max) continue;
    try { list.addSubnet(addr, prefix, family === 4 ? "ipv4" : "ipv6"); } catch {}
  }
  return list;
}

/** True only for globally routable IPs (plus explicit Fake-IP CIDRs when not hard-blocked). */
export function isPublicAddress(address, { allowedCidrs = DEFAULT_FAKE_IP_CIDRS, allowedList } = {}) {
  const text = String(address ?? "").split("%")[0];
  const family = net.isIP(text);
  if (!family) return false;
  if (isHardBlocked(text)) return false;
  const list = allowedList ?? buildAllowedList(allowedCidrs);
  if (list.check(text, family === 4 ? "ipv4" : "ipv6")) return true;
  return family === 4 ? isPublicIPv4(text) : isPublicIPv6(text);
}

function bareHost(hostname) {
  return String(hostname ?? "").replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
}

function isReservedHostname(host) {
  const h = String(host ?? "").replace(/\.+$/, "");
  return (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal")
  );
}

/** Custom dns.lookup wrapper rejecting private/loopback/metadata targets on connect. */
export function makeSafeLookup(allowedCidrs = DEFAULT_FAKE_IP_CIDRS) {
  const allowedList = buildAllowedList(allowedCidrs);
  return function safeLookup(hostname, options, callback) {
    let opts = options;
    let cb = callback;
    if (typeof opts === "function") {
      cb = opts;
      opts = {};
    }
    const host = bareHost(hostname);
    if (isReservedHostname(host)) {
      cb(new Error(`SSRF blocked: "${host}" is a reserved local hostname`));
      return;
    }
    dns.lookup(host, { ...opts, all: true }, (err, addresses) => {
      if (err) { cb(err); return; }
      const list = Array.isArray(addresses) ? addresses : [];
      const blocked = list.find((e) => !isPublicAddress(e.address, { allowedList }));
      if (blocked) {
        cb(new Error(`SSRF blocked: ${host} resolves to private address ${blocked.address}`));
        return;
      }
      if (opts?.all) { cb(null, list); return; }
      cb(null, list[0]?.address, list[0]?.family);
    });
  };
}

/** Validate URL scheme, credentials, literal IP, and DNS resolution against SSRF. */
export async function assertPublicUrl(
  rawUrl,
  { lookup = dns.promises.lookup, allowedCidrs = DEFAULT_FAKE_IP_CIDRS, allowUnresolvedWhenProxied = false } = {},
) {
  let target;
  try { target = new URL(String(rawUrl ?? "")); } catch { throw new Error("smart-webfetch: invalid URL"); }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    throw new Error(`smart-webfetch: only http/https URLs are supported (got "${target.protocol}")`);
  }
  if (target.username || target.password) {
    throw new Error("smart-webfetch: URLs with embedded credentials are not allowed");
  }
  const host = bareHost(target.hostname);
  if (!host) throw new Error("smart-webfetch: URL has no host");
  if (isReservedHostname(host)) {
    throw new Error(`SSRF blocked: "${host}" is a reserved local hostname`);
  }
  if (net.isIP(host)) {
    if (!isPublicAddress(host, { allowedCidrs })) {
      throw new Error(`SSRF blocked: ${host} is a private address`);
    }
    return target;
  }
  let addresses;
  try {
    addresses = await lookup(host, { all: true });
  } catch {
    if (allowUnresolvedWhenProxied) return target;
    throw new Error(`cannot resolve host "${host}"`);
  }
  const list = Array.isArray(addresses) ? addresses : [addresses];
  if (list.length === 0) {
    if (allowUnresolvedWhenProxied) return target;
    throw new Error(`cannot resolve host "${host}"`);
  }
  const blocked = list.find((e) => !isPublicAddress(e?.address ?? e, { allowedCidrs }));
  if (blocked) {
    throw new Error(`SSRF blocked: ${host} resolves to private address ${blocked.address ?? blocked}`);
  }
  return target;
}

/* ── Unified HTTP(S) / SOCKS5 transport ── */

function combineSignals(signal, timeoutMs) {
  const list = [];
  if (signal) list.push(signal);
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) list.push(AbortSignal.timeout(timeoutMs));
  return list.length ? AbortSignal.any(list) : undefined;
}

function abortError(signal) {
  return signal?.reason ?? new Error("aborted");
}

function onAbort(signal, fn) {
  if (!signal) return () => {};
  if (signal.aborted) { fn(); return () => {}; }
  signal.addEventListener("abort", fn, { once: true });
  return () => signal.removeEventListener("abort", fn);
}

/** Parse http/https/socks5/socks5h/socks proxy URL. Returns structured descriptor or null. */
export function parseProxyUrl(proxyUrl) {
  const raw = String(proxyUrl ?? "").trim();
  if (!raw) return null;
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (!["http:", "https:", "socks5:", "socks5h:", "socks:"].includes(u.protocol)) return null;
  if (!u.hostname) return null;
  const kind = u.protocol.startsWith("socks") ? "socks5" : u.protocol === "https:" ? "https" : "http";
  return {
    kind,
    host: bareHost(u.hostname),
    port: Number(u.port) || (kind === "socks5" ? 1080 : kind === "https" ? 443 : 80),
    username: u.username ? decodeURIComponent(u.username) : "",
    password: u.password ? decodeURIComponent(u.password) : "",
    url: raw,
  };
}

function proxyAuthHeader(proxy) {
  if (!proxy?.username && !proxy?.password) return undefined;
  return "Basic " + Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64");
}

/** Open an HTTP/HTTPS CONNECT tunnel through a proxy; resolves the raw socket. */
export function connectHttpTunnel(proxy, host, port, signal) {
  const p = typeof proxy === "string" ? parseProxyUrl(proxy) : proxy;
  if (!p || (p.kind !== "http" && p.kind !== "https")) {
    return Promise.reject(new Error(`smart-websearch: invalid HTTP proxy "${maskProxyUrl(proxy)}"`));
  }
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const cleanHost = bareHost(host);
    const authority = net.isIP(cleanHost) === 6 ? `[${cleanHost}]:${port}` : `${cleanHost}:${port}`;
    const headers = { Host: authority };
    const auth = proxyAuthHeader(p);
    if (auth) headers["Proxy-Authorization"] = auth;
    const req = (p.kind === "https" ? https : http).request({
      host: p.host,
      port: p.port,
      method: "CONNECT",
      path: authority,
      headers,
      agent: false,
      setHost: false,
    });
    let settled = false;
    let off = () => {};
    const done = (fn, arg) => { if (!settled) { settled = true; off(); fn(arg); } };
    req.once("connect", (res, socket) => {
      if (settled || signal?.aborted) {
        socket.destroy();
        done(reject, abortError(signal));
        return;
      }
      if (res.statusCode !== 200) {
        socket.destroy();
        done(reject, new Error(`proxy CONNECT failed: HTTP ${res.statusCode}`));
        return;
      }
      done(resolve, socket);
    });
    req.once("error", (e) => done(reject, e));
    off = onAbort(signal, () => {
      const err = abortError(signal);
      req.destroy(err);
      done(reject, err);
    });
    if (!settled) req.end();
  });
}

function buildSocks5ConnectPacket(host, port) {
  const clean = bareHost(host);
  const portBuf = Buffer.from([(port >> 8) & 0xff, port & 0xff]);
  const family = net.isIP(clean);
  if (family === 4) {
    const parts = ipv4Parts(clean);
    return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x01, ...parts]), portBuf]);
  }
  if (family === 6) {
    const bytes = parseIPv6Bytes(clean);
    if (bytes) return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x04]), Buffer.from(bytes), portBuf]);
  }
  const hostBuf = Buffer.from(clean, "utf8");
  if (hostBuf.length > 255) throw new Error("socks5: hostname exceeds 255 bytes");
  return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]);
}

/** Open a SOCKS5 tunnel (RFC 1928, ATYP 0x01/0x04 for IP literals, 0x03 remote DNS for names). */
export function connectSocks5Tunnel(proxy, host, port, signal) {
  const p = typeof proxy === "string" ? parseProxyUrl(proxy) : proxy;
  if (!p || p.kind !== "socks5") {
    return Promise.reject(new Error(`smart-websearch: invalid SOCKS5 proxy "${maskProxyUrl(proxy)}"`));
  }
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: p.host, port: p.port });
    let settled = false;
    let stage = "greeting";
    let buf = Buffer.alloc(0);
    let off = () => {};

    const detach = () => {
      off();
      socket.removeListener("data", onData);
      socket.removeListener("error", onErr);
      socket.removeListener("close", onClose);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      detach();
      try { socket.destroy(); } catch {}
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const succeed = (leftover) => {
      if (settled) return;
      settled = true;
      // Pause and detach handshake handlers BEFORE unshift() so sticky payload never triggers onData recursion.
      if (leftover.length > 0) socket.pause();
      detach();
      if (leftover.length > 0) {
        socket.unshift(leftover);
        setImmediate(() => { if (!socket.destroyed) socket.resume(); });
      }
      resolve(socket);
    };

    const onErr = (e) => fail(new Error(`socks5 ${p.host}:${p.port}: ${e.message}`, { cause: e }));
    const onClose = () => fail(new Error(`socks5 ${p.host}:${p.port} closed during handshake`));

    const sendConnect = () => {
      socket.write(buildSocks5ConnectPacket(host, port));
    };

    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      try {
        if (stage === "greeting") {
          if (buf.length < 2) return;
          if (buf[0] !== 0x05) return fail(new Error(`socks5: unexpected version ${buf[0]}`));
          const method = buf[1];
          buf = buf.subarray(2);
          if (method === 0xff) return fail(new Error("socks5: no acceptable auth method"));
          if (method === 0x02) {
            stage = "auth";
            const u = Buffer.from(p.username, "utf8");
            const pw = Buffer.from(p.password, "utf8");
            if (u.length > 255 || pw.length > 255) return fail(new Error("socks5: credentials exceed 255 bytes"));
            socket.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([pw.length]), pw]));
            return;
          }
          if (method !== 0x00) return fail(new Error(`socks5: unsupported auth method ${method}`));
          stage = "reply";
          sendConnect();
          return;
        }
        if (stage === "auth") {
          if (buf.length < 2) return;
          const status = buf[1];
          buf = buf.subarray(2);
          if (status !== 0x00) return fail(new Error("socks5: authentication rejected"));
          stage = "reply";
          sendConnect();
          return;
        }
        if (stage === "reply") {
          if (buf.length < 4) return;
          const rep = buf[1];
          if (rep !== 0x00) {
            const reasons = {
              1: "general failure", 2: "not allowed", 3: "network unreachable",
              4: "host unreachable", 5: "connection refused", 6: "TTL expired",
              7: "command not supported", 8: "address type not supported",
            };
            return fail(new Error(`socks5: ${reasons[rep] ?? `error ${rep}`}`));
          }
          const atyp = buf[3];
          let addrLen = -1;
          if (atyp === 0x01) addrLen = 4;
          else if (atyp === 0x04) addrLen = 16;
          else if (atyp === 0x03) {
            if (buf.length < 5) return;
            addrLen = 1 + buf[4];
          }
          if (addrLen < 0) return fail(new Error(`socks5: bad reply atyp ${atyp}`));
          const need = 4 + addrLen + 2;
          if (buf.length < need) return;
          const leftover = buf.subarray(need);
          buf = Buffer.alloc(0);
          succeed(leftover);
        }
      } catch (e) {
        fail(e);
      }
    };

    socket.once("connect", () => {
      const methods = p.username || p.password ? [0x00, 0x02] : [0x00];
      socket.write(Buffer.from([0x05, methods.length, ...methods]));
    });
    socket.on("data", onData);
    socket.once("error", onErr);
    socket.once("close", onClose);
    off = onAbort(signal, () => fail(abortError(signal)));
  });
}

function hasZlibHeader(chunk) {
  if (!chunk || chunk.length < 2) return false;
  return (chunk[0] & 0x0f) === 8 && (((chunk[0] << 8) | chunk[1]) % 31 === 0);
}

/**
 * Wrap HTTP response stream with gzip/deflate/br decompression (raw deflate supported
 * even with 1-byte initial chunks) and destroy the decoder on aborted/premature close.
 */
export function wrapDecompressedStream(res, contentEncoding) {
  const enc = String(contentEncoding ?? "").trim().toLowerCase();
  const out = new PassThrough();
  let decoder = null;
  let ended = false;
  let canceledByConsumer = false;
  let cleanupHead = null;

  const failOut = (err) => {
    if (canceledByConsumer) return;
    const e = err instanceof Error ? err : new Error(String(err));
    try { decoder?.destroy(e); } catch {}
    try { if (!out.destroyed) out.destroy(e); } catch {}
  };

  res.on("end", () => { ended = true; });
  res.on("aborted", () => failOut(new Error("upstream response aborted")));
  res.on("error", failOut);
  res.on("close", () => {
    if (!ended && !res.complete) failOut(new Error("upstream closed prematurely"));
  });
  out.once("close", () => {
    if (!ended) {
      canceledByConsumer = true;
      try { cleanupHead?.(); } catch {}
      try { decoder?.destroy(); } catch {}
      try { if (!res.destroyed) res.destroy(); } catch {}
    }
  });

  if (!enc || enc === "identity") {
    res.pipe(out);
    return Readable.toWeb(out);
  }

  const pipeThrough = (dec) => {
    decoder = dec;
    dec.on("error", (e) => { if (!out.destroyed) out.destroy(e); });
    dec.pipe(out);
  };

  if (enc === "gzip" || enc === "x-gzip") {
    pipeThrough(zlib.createGunzip());
    res.pipe(decoder);
    return Readable.toWeb(out);
  }
  if (enc === "br") {
    pipeThrough(zlib.createBrotliDecompress());
    res.pipe(decoder);
    return Readable.toWeb(out);
  }
  if (enc === "deflate") {
    let headBuf = Buffer.alloc(0);
    const cleanup = () => {
      cleanupHead = null;
      res.removeListener("data", onHead);
      res.removeListener("end", onHeadEnd);
    };
    cleanupHead = cleanup;
    const onHead = (chunk) => {
      headBuf = Buffer.concat([headBuf, chunk]);
      if (headBuf.length < 2) return;
      cleanup();
      pipeThrough(hasZlibHeader(headBuf) ? zlib.createInflate() : zlib.createInflateRaw());
      decoder.write(headBuf);
      res.pipe(decoder);
    };
    const onHeadEnd = () => {
      cleanup();
      if (headBuf.length === 0) {
        if (!out.destroyed) out.end();
        return;
      }
      pipeThrough(zlib.createInflateRaw());
      decoder.end(headBuf);
    };
    res.on("data", onHead);
    res.once("end", onHeadEnd);
    return Readable.toWeb(out);
  }

  res.pipe(out);
  return Readable.toWeb(out);
}

function openProxySocket(proxy, host, port, signal) {
  return proxy.kind === "socks5"
    ? connectSocks5Tunnel(proxy, host, port, signal)
    : connectHttpTunnel(proxy, host, port, signal);
}

function hasHeader(headers, name) {
  const low = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === low);
}

/** Execute one HTTP(S) request via Node http/https (direct with optional safeLookup, or via HTTP/HTTPS/SOCKS5 proxy). */
export function nodeRequestOnce(
  urlStr,
  { method = "GET", headers = {}, body, signal, proxy = null, ssrfGuard = false, allowedCidrs = DEFAULT_FAKE_IP_CIDRS } = {},
) {
  const u = new URL(urlStr);
  const secure = u.protocol === "https:";
  const host = bareHost(u.hostname);
  const port = Number(u.port) || (secure ? 443 : 80);
  const parsedProxy = proxy ? (typeof proxy === "string" ? parseProxyUrl(proxy) : proxy) : null;
  if (proxy && !parsedProxy) {
    return Promise.reject(new Error(`smart-websearch: unsupported or invalid proxy "${maskProxyUrl(proxy)}"`));
  }
  if (signal?.aborted) return Promise.reject(abortError(signal));

  const bodyBuf = body === undefined || body === null
    ? null
    : Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");

  return new Promise((resolve, reject) => {
    let settled = false;
    let activeSocket = null;
    let activeReq = null;
    let offGlobal = () => {};

    const done = (fn, arg) => {
      if (!settled) { settled = true; fn(arg); }
    };

    offGlobal = onAbort(signal, () => {
      const err = abortError(signal);
      try { activeReq?.destroy(err); } catch {}
      try { activeSocket?.destroy(err); } catch {}
      done(reject, err);
    });
    if (settled) return;

    const sendRequest = (socket) => {
      if (settled || signal?.aborted) {
        try { socket?.destroy(); } catch {}
        done(reject, abortError(signal));
        return;
      }
      const reqHeaders = { "Accept-Encoding": "gzip, deflate, br", ...headers };
      if (bodyBuf && !hasHeader(reqHeaders, "content-length")) {
        reqHeaders["Content-Length"] = String(bodyBuf.length);
      }

      let transport = secure ? https : http;
      let opts;
      if (parsedProxy && !secure && parsedProxy.kind !== "socks5") {
        transport = parsedProxy.kind === "https" ? https : http;
        const auth = proxyAuthHeader(parsedProxy);
        if (auth && !hasHeader(reqHeaders, "proxy-authorization")) {
          reqHeaders["Proxy-Authorization"] = auth;
        }
        opts = {
          host: parsedProxy.host,
          port: parsedProxy.port,
          method,
          path: urlStr,
          headers: { ...reqHeaders, Host: u.host },
          agent: false,
          setHost: false,
        };
      } else {
        const tunnelAgent = socket
          ? Object.assign(new transport.Agent({ keepAlive: false, maxSockets: 1 }), { createConnection: () => socket })
          : null;
        opts = {
          host,
          port,
          method,
          path: u.pathname + u.search,
          headers: reqHeaders,
          ...(secure ? { ALPNProtocols: ["http/1.1"] } : {}),
          ...(tunnelAgent
            ? { agent: tunnelAgent }
            : { agent: false, ...(ssrfGuard ? { lookup: makeSafeLookup(allowedCidrs) } : {}) }),
        };
      }

      const req = transport.request(opts, (res) => {
        const ce = res.headers["content-encoding"];
        const encLower = String(ce ?? "").trim().toLowerCase();
        const decompressed = Boolean(encLower && encLower !== "identity" && ["gzip", "x-gzip", "deflate", "br"].includes(encLower));
        const h = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (v == null) continue;
          const low = k.toLowerCase();
          if (decompressed && (low === "content-encoding" || low === "content-length")) continue;
          if (Array.isArray(v)) { for (const x of v) h.append(k, String(x)); } else h.append(k, String(v));
        }
        const status = res.statusCode ?? 502;
        const noBody = method === "HEAD" || status === 204 || status === 205 || status === 304;
        if (noBody) res.resume();
        const resBody = noBody ? null : wrapDecompressedStream(res, ce);
        res.once("close", offGlobal);
        res.once("end", offGlobal);
        const response = new Response(resBody, { status, headers: h });
        Object.defineProperty(response, "url", { value: urlStr, enumerable: true });
        done(resolve, response);
      });
      activeReq = req;
      req.once("error", (e) => { offGlobal(); done(reject, e); });
      if (bodyBuf && method !== "GET" && method !== "HEAD") req.write(bodyBuf);
      req.end();
    };

    if (!parsedProxy) {
      sendRequest(null);
      return;
    }

    if (secure) {
      openProxySocket(parsedProxy, host, port, signal)
        .then((raw) => {
          if (settled || signal?.aborted) { raw.destroy(); done(reject, abortError(signal)); return; }
          const t = tls.connect({
            socket: raw,
            ...(net.isIP(host) ? {} : { servername: host }),
            ALPNProtocols: ["http/1.1"],
          });
          activeSocket = t;
          t.once("secureConnect", () => sendRequest(t));
          t.once("error", (e) => { offGlobal(); done(reject, e); });
        })
        .catch((e) => { offGlobal(); done(reject, e); });
    } else if (parsedProxy.kind === "socks5") {
      connectSocks5Tunnel(parsedProxy, host, port, signal)
        .then((raw) => {
          if (settled || signal?.aborted) { raw.destroy(); done(reject, abortError(signal)); return; }
          activeSocket = raw;
          sendRequest(raw);
        })
        .catch((e) => { offGlobal(); done(reject, e); });
    } else {
      sendRequest(null);
    }
  });
}

function stripCrossOriginHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    const low = k.toLowerCase();
    if (low === "authorization" || low === "cookie" || low === "proxy-authorization") continue;
    out[k] = v;
  }
  return out;
}

/**
 * Unified HTTP(S) fetch:
 * - Uses `fetchImpl ?? globalThis.fetch` when `fetchImpl` is provided or neither `proxy` nor `ssrfGuard` is active.
 * - Uses Node transport with SSRF per-hop validation and HTTP/HTTPS/SOCKS5 proxy tunneling otherwise.
 */
export async function httpFetch(
  url,
  {
    method = "GET",
    headers = {},
    body,
    signal,
    timeoutMs,
    proxy = null,
    redirect = "follow",
    ssrfGuard = false,
    allowedCidrs = DEFAULT_FAKE_IP_CIDRS,
    ssrfLookup,
    fetchImpl,
  } = {},
) {
  const sig = combineSignals(signal, timeoutMs);
  const parsedProxy = proxy ? parseProxyUrl(proxy) : null;
  if (proxy && !parsedProxy) {
    throw new Error(`smart-websearch: unsupported or invalid proxy "${maskProxyUrl(proxy)}"`);
  }

  if (fetchImpl || (!parsedProxy && !ssrfGuard)) {
    if (ssrfGuard) await assertPublicUrl(url, { lookup: ssrfLookup, allowedCidrs });
    return (fetchImpl ?? globalThis.fetch)(url, {
      method,
      headers,
      ...(body !== undefined && body !== null && method !== "GET" && method !== "HEAD" ? { body } : {}),
      signal: sig,
      redirect,
    });
  }

  let current = url;
  let curMethod = method;
  let curHeaders = { ...headers };
  let curBody = body;

  for (let hop = 0; hop <= 6; hop++) {
    if (ssrfGuard) {
      await assertPublicUrl(current, {
        lookup: ssrfLookup,
        allowedCidrs,
        allowUnresolvedWhenProxied: Boolean(parsedProxy),
      });
    }
    const res = await nodeRequestOnce(current, {
      method: curMethod,
      headers: curHeaders,
      body: curBody,
      signal: sig,
      proxy: parsedProxy,
      ssrfGuard,
      allowedCidrs,
    });
    if (redirect === "manual") return res;
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get("location");
      await res.body?.cancel?.().catch(() => {});
      if (!loc) return res;
      if (redirect === "error") {
        throw new TypeError(`unexpected redirect (HTTP ${res.status}) from ${current}`);
      }
      if (hop === 6) throw new Error("smart-websearch: too many redirects");
      const nextUrl = new URL(loc, current).toString();
      if (new URL(nextUrl).origin !== new URL(current).origin) {
        curHeaders = stripCrossOriginHeaders(curHeaders);
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && curMethod === "POST")) {
        curMethod = "GET";
        curBody = undefined;
      }
      current = nextUrl;
      continue;
    }
    return res;
  }
  throw new Error("smart-websearch: too many redirects");
}
