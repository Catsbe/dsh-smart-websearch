/**
 * Protocol-aware auto-detection of local HTTP / SOCKS5 proxy endpoints.
 *
 * Resolution order when `proxyUrl` is blank / "auto":
 *   1. Standard environment variables (HTTPS_PROXY / HTTP_PROXY / ALL_PROXY)
 *   2. Windows Internet Settings registry proxy (when ProxyEnable = 1)
 *   3. Parallel protocol-level probe of common local proxy ports (HTTP + SOCKS5)
 *   4. Direct / TUN mode (`url: null`) when no active proxy is listening
 *
 * Results are cached briefly so searches/fetches don't re-probe on every call.
 * @license Apache-2.0
 */
import net from "node:net";
import { execFile } from "node:child_process";

/** Common local HTTP / SOCKS5 proxy ports ordered by prevalence. */
export const COMMON_PROXY_PORTS = [
  { port: 7897, label: "Clash Verge / Mihomo" },
  { port: 7890, label: "Clash / ClashX / CFW" },
  { port: 10809, label: "v2rayN (HTTP)" },
  { port: 10808, label: "v2rayN (SOCKS5)" },
  { port: 1081, label: "ShadowsocksR / Brook" },
  { port: 1080, label: "SOCKS5 / Local Proxy" },
  { port: 20171, label: "v2rayA (HTTP)" },
  { port: 33210, label: "Sing-box / NekoBox" },
  { port: 8888, label: "Charles / Local HTTP" },
  { port: 8080, label: "HTTP Proxy (8080)" },
];

const SUPPORTED_SCHEMES = new Set(["http:", "https:", "socks5:", "socks5h:", "socks:"]);

/** Determine proxy protocol tag from normalized URL. */
export function proxyProtocolOf(proxyUrl) {
  if (!proxyUrl) return null;
  try {
    const p = new URL(proxyUrl).protocol;
    if (p.startsWith("socks")) return "socks5";
    if (p === "https:") return "https";
    if (p === "http:") return "http";
  } catch {}
  return null;
}

/**
 * Normalize user-supplied proxy input ("7897", "127.0.0.1:7897", "http://...",
 * "socks5://user:pass@127.0.0.1:10808") into a valid proxy URL, "DIRECT", or null.
 * Preserves embedded proxy credentials.
 */
export function normalizeProxyInput(raw) {
  const s = String(raw ?? "").trim();
  if (!s || s.toLowerCase() === "auto") return null;
  if (s.toLowerCase() === "none" || s.toLowerCase() === "direct" || s.toLowerCase() === "off") {
    return "DIRECT";
  }
  if (/^\d{2,5}$/.test(s)) {
    const port = Number(s);
    if (port >= 1 && port <= 65535) return `http://127.0.0.1:${port}`;
    return null;
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `http://${s}`;
  try {
    const u = new URL(withScheme);
    if (!SUPPORTED_SCHEMES.has(u.protocol) || !u.hostname) return null;
    u.pathname = "";
    u.search = "";
    u.hash = "";
    return u.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/** Read HTTP(S)/SOCKS proxy from process environment. */
export function detectEnvProxy() {
  const keys = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];
  for (const k of keys) {
    const val = process.env[k];
    if (!val) continue;
    const norm = normalizeProxyInput(val);
    if (norm && norm !== "DIRECT") {
      return { url: norm, source: `env:${k}`, protocol: proxyProtocolOf(norm) };
    }
  }
  return null;
}

/** Parse Windows `ProxyServer` value like `127.0.0.1:7890` or `http=127.0.0.1:7890;socks=127.0.0.1:1080`. */
export function parseWindowsProxyServer(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  if (!s.includes("=")) return normalizeProxyInput(s);
  const parts = s.split(";").map((p) => p.trim()).filter(Boolean);
  const map = new Map();
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq > 0) map.set(part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1).trim());
  }
  for (const key of ["https", "http", "socks"]) {
    const hit = map.get(key);
    if (!hit) continue;
    const candidate = key === "socks" && !/:\/\//.test(hit) ? `socks5://${hit}` : hit;
    const norm = normalizeProxyInput(candidate);
    if (norm && norm !== "DIRECT") return norm;
  }
  return null;
}

/** Query Windows Internet Settings registry when running on win32. */
export function detectWindowsSystemProxy(timeoutMs = 600) {
  if (process.platform !== "win32") return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      "reg",
      ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
      { timeout: timeoutMs, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) { resolve(null); return; }
        const enabled = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(stdout);
        if (!enabled || Number.parseInt(enabled[1], 16) !== 1) { resolve(null); return; }
        const server = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(stdout);
        const url = parseWindowsProxyServer(server?.[1]);
        resolve(url ? { url, source: "windows-system-proxy", protocol: proxyProtocolOf(url) } : null);
      },
    );
  });
}

function isHttpProxyResponse(head) {
  const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})\b/i.exec(head);
  if (!statusMatch) return false;
  const code = Number(statusMatch[1]);
  const headersBlock = head.split("\r\n\r\n")[0];
  if (code === 200) return !/^content-type:\s*text\/html\b/im.test(headersBlock);
  if (code === 407 || code === 502 || code === 503 || code === 504) return true;
  return /^(?:proxy-authenticate|proxy-agent|via|proxy-connection):/im.test(headersBlock);
}

function probeHttpProxy(port, timeoutMs = 220) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    let done = false;
    let head = "";
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch {}
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => {
      socket.write("CONNECT 127.0.0.1:1 HTTP/1.1\r\nHost: 127.0.0.1:1\r\n\r\n");
    });
    socket.on("data", (chunk) => {
      head += chunk.toString("latin1");
      if (!head.includes("\r\n\r\n") && head.length < 1024) return;
      finish(isHttpProxyResponse(head));
    });
    socket.once("end", () => finish(isHttpProxyResponse(head)));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

function probeSocks5Proxy(port, timeoutMs = 220) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    let done = false;
    let buf = Buffer.alloc(0);
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch {}
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => {
      socket.write(Buffer.from([0x05, 0x01, 0x00]));
    });
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 2) return;
      finish(buf[0] === 0x05 && (buf[1] === 0x00 || buf[1] === 0x02));
    });
    socket.once("end", () => finish(false));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

/**
 * Protocol-level probe against 127.0.0.1:port.
 * Filters out ordinary local web servers (e.g. Vite/Express on 8080 returning 200/404)
 * and distinguishes HTTP proxies from SOCKS5-only proxies.
 */
export async function probeProxyPort(port, timeoutMs = 220) {
  const [isHttp, isSocks5] = await Promise.all([
    probeHttpProxy(port, timeoutMs),
    probeSocks5Proxy(port, timeoutMs),
  ]);
  const protocols = [];
  if (isHttp) protocols.push("http");
  if (isSocks5) protocols.push("socks5");
  if (protocols.length === 0) {
    return { open: false, protocol: null, protocols: [], url: null };
  }
  const primary = isHttp ? "http" : "socks5";
  return {
    open: true,
    protocol: primary,
    protocols,
    url: `${primary}://127.0.0.1:${port}`,
  };
}

/** Backward-compatible boolean helper (true only when port speaks HTTP or SOCKS5 proxy protocol). */
export async function probeLocalPort(port, timeoutMs = 220) {
  const res = await probeProxyPort(port, timeoutMs);
  return res.open;
}

/** Probe all common local proxy ports in parallel; returns check list + first working proxy. */
export async function probeCommonProxyPorts(ports = COMMON_PROXY_PORTS, timeoutMs = 220) {
  const checks = await Promise.all(
    ports.map(async (entry) => {
      const probe = await probeProxyPort(entry.port, timeoutMs);
      return {
        ...entry,
        open: probe.open,
        protocol: probe.protocol,
        protocols: probe.protocols,
        url: probe.url ?? `http://127.0.0.1:${entry.port}`,
      };
    }),
  );
  const firstOpen = checks.find((c) => c.open) ?? null;
  return { checks, firstOpen };
}

/**
 * Create a cached auto-resolving proxy resolver.
 * Never throws; returns `{ url: string | null, mode: string, source: string, protocol: string | null, openPorts?: Array }`.
 */
export function createProxyResolver({
  configuredProxy = "",
  defaultProxyPort = 7890,
  ttlMs = 30000,
} = {}) {
  let cached = null;
  let expiresAt = 0;
  let inflight = null;
  let gen = 0;

  const fallbackPort = Number.isInteger(defaultProxyPort) && defaultProxyPort >= 1 && defaultProxyPort <= 65535
    ? defaultProxyPort
    : 7890;

  async function detectNow() {
    const explicit = normalizeProxyInput(configuredProxy);
    if (explicit === "DIRECT") {
      return { url: null, mode: "direct", source: "configured:direct", protocol: null, openPorts: [] };
    }
    if (explicit) {
      return { url: explicit, mode: "manual", source: "configured:proxyUrl", protocol: proxyProtocolOf(explicit), openPorts: [] };
    }

    const env = detectEnvProxy();
    if (env) {
      return { url: env.url, mode: "auto", source: env.source, protocol: env.protocol, openPorts: [] };
    }

    const win = await detectWindowsSystemProxy();
    if (win) {
      return { url: win.url, mode: "auto", source: win.source, protocol: win.protocol, openPorts: [] };
    }

    const candidates = COMMON_PROXY_PORTS.some((e) => e.port === fallbackPort)
      ? COMMON_PROXY_PORTS
      : [{ port: fallbackPort, label: "Configured Default" }, ...COMMON_PROXY_PORTS];

    const { checks, firstOpen } = await probeCommonProxyPorts(candidates);
    const openPorts = checks
      .filter((c) => c.open)
      .map((c) => ({ port: c.port, label: c.label, url: c.url, protocol: c.protocol, protocols: c.protocols }));

    if (firstOpen) {
      return {
        url: firstOpen.url,
        mode: "auto",
        source: `port-probe:${firstOpen.port} (${firstOpen.label}, ${firstOpen.protocols.join("/")})`,
        protocol: firstOpen.protocol,
        openPorts,
        checks,
      };
    }

    // No active proxy port found: return url=null so callers go straight to direct/TUN without hitting ECONNREFUSED.
    return {
      url: null,
      mode: "direct-fallback",
      source: "none (no active proxy detected; using direct / TUN)",
      protocol: null,
      openPorts,
      checks,
    };
  }

  return {
    async resolve(forceRefresh = false) {
      const now = Date.now();
      if (!forceRefresh && cached && now < expiresAt) return cached;
      if (!inflight || forceRefresh) {
        const myGen = ++gen;
        const p = detectNow()
          .then((res) => {
            if (myGen === gen) {
              cached = res;
              expiresAt = Date.now() + ttlMs;
            }
            return res;
          })
          .finally(() => {
            if (myGen === gen) inflight = null;
          });
        inflight = p;
      }
      return inflight;
    },
    invalidate() {
      gen++;
      cached = null;
      expiresAt = 0;
      inflight = null;
    },
  };
}
