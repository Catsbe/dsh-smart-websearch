/**
 * Same-origin + DSH connection-authenticated HTTP routes bridging Settings UI to Host.
 * Persists configuration through `ctx.get("configEditor")` per DSH configuration policy.
 * @license Apache-2.0
 */
import { maskProxyUrl, redactSecrets } from "./net.js";
import { COMMON_PROXY_PORTS, normalizeProxyInput } from "./proxy-detect.js";

const VALID_ENGINES = new Set(["bing", "baidu", "exa", "tavily", "ddg-lite"]);
const TESTABLE_CHANNELS = ["bing-cn", "baidu", "bing-www", "exa", "tavily", "ddg"];

export const OFFICIAL_SEARCH_IDS = new Set(["deepseek-search-api", "deepseek-official"]);
export const OFFICIAL_FETCH_ID = "deepseek-fetch-api";

/** Read active provider ID from Cordis config ref or legacy ctx.web property. */
export function readProviderSelection(web, key) {
  const ref = web?.config?.[key];
  if (ref !== undefined && ref !== null && typeof ref.get === "function") {
    return { ref, current: ref.get() };
  }
  const legacyProp = key === "searchProvider" ? "searchProviderId" : "fetchProviderId";
  return { ref: null, current: web?.[legacyProp] };
}

/**
 * Compute runtime provider takeover mutations when unset or at factory defaults.
 * Never infers factory search state from an already taken-over fetch provider.
 */
export function planProviderTakeover(web, { searchProviderId, fetchProviderId }) {
  const sSel = readProviderSelection(web, "searchProvider");
  const fSel = readProviderSelection(web, "fetchProvider");
  const ops = [];
  const legacyAssigns = [];

  const isFactoryFetch = !fSel.current || fSel.current === "http"
    || (fSel.current === OFFICIAL_FETCH_ID && OFFICIAL_SEARCH_IDS.has(sSel.current));
  if (fSel.current !== fetchProviderId && isFactoryFetch) {
    if (fSel.ref !== null) ops.push({ op: "set", path: ["fetchProvider"], value: fetchProviderId });
    else legacyAssigns.push(["fetchProviderId", fetchProviderId]);
  }

  const isFactorySearch = !sSel.current
    || (OFFICIAL_SEARCH_IDS.has(sSel.current) && (!fSel.current || fSel.current === "http"));
  if (sSel.current !== searchProviderId && isFactorySearch) {
    if (sSel.ref !== null) ops.push({ op: "set", path: ["searchProvider"], value: searchProviderId });
    else legacyAssigns.push(["searchProviderId", searchProviderId]);
  }

  return { ops, legacyAssigns };
}

/** Compute mutations restoring only providers currently managed by this plugin. */
export function planProviderRestore(web, { searchProviderId, fetchProviderId }) {
  const sSel = readProviderSelection(web, "searchProvider");
  const fSel = readProviderSelection(web, "fetchProvider");
  const ops = [];
  const legacyAssigns = [];
  const fields = [];

  if (sSel.current === searchProviderId) {
    if (sSel.ref !== null) ops.push({ op: "set", path: ["searchProvider"], value: "deepseek-official" });
    else legacyAssigns.push(["searchProviderId", "deepseek-official"]);
    fields.push("searchProvider");
  }
  if (fSel.current === fetchProviderId) {
    if (fSel.ref !== null) ops.push({ op: "set", path: ["fetchProvider"], value: "http" });
    else legacyAssigns.push(["fetchProviderId", "http"]);
    fields.push("fetchProvider");
  }

  return { ops, legacyAssigns, fields };
}

function sendJson(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
  });
  response.end(payload);
}

function isSameOrigin(request) {
  if (String(request.headers["sec-fetch-site"] ?? "").toLowerCase() === "cross-site") {
    return false;
  }
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === request.headers.host;
  } catch {
    return false;
  }
}

function isLoopbackAddress(addr) {
  if (!addr) return false;
  const s = String(addr).trim().toLowerCase();
  return s === "127.0.0.1" || s === "::1" || s === "::ffff:127.0.0.1";
}

export function bridgeAuthRejection(request, connection) {
  if (!connection) return 503;
  if (typeof connection.admit === "function") {
    try {
      const admission = connection.admit(request);
      if (admission && typeof admission === "object" && "rejection" in admission) return admission.rejection;
      if (admission && typeof admission === "object" && "peer" in admission) return undefined;
      return 503;
    } catch {
      return 503;
    }
  }
  if (typeof connection.requestRejection === "function") {
    try {
      return connection.requestRejection(request) ?? undefined;
    } catch {
      return 503;
    }
  }
  return 503;
}

export function checkBridgeAccess(request, connection) {
  if (!isSameOrigin(request)) {
    return { ok: false, status: 403, error: "untrusted origin" };
  }
  if (connection !== undefined && connection !== null) {
    const rejection = bridgeAuthRejection(request, connection);
    if (rejection) {
      return { ok: false, status: typeof rejection === "number" ? rejection : 403, error: "unauthorized" };
    }
    return { ok: true };
  }
  const remote = request.socket?.remoteAddress;
  if (remote !== undefined && !isLoopbackAddress(remote)) {
    return { ok: false, status: 403, error: "forbidden: loopback required when auth service is unavailable" };
  }
  return { ok: true };
}

function sanitizeDetected(det) {
  if (!det || typeof det !== "object") return det;
  const maskedUrl = det.url ? maskProxyUrl(det.url) : det.url;
  const secrets = det.url && maskedUrl !== det.url ? [det.url] : [];
  return {
    ...det,
    url: maskedUrl,
    source: redactSecrets(det.source ?? "", secrets),
  };
}

function readJsonBody(request, maxBytes = 64 * 1024) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      reject(err);
    };
    request.on("data", (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) {
        try { request.destroy(); } catch {}
        fail(Object.assign(new Error("request body too large"), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (done) return;
      done = true;
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) return resolveBody({});
      try {
        resolveBody(JSON.parse(text));
      } catch (err) {
        reject(Object.assign(new Error(`invalid JSON: ${err.message}`), { status: 400 }));
      }
    });
    request.on("error", fail);
    request.once("aborted", () => fail(Object.assign(new Error("request aborted"), { status: 400 })));
    request.once("close", () => fail(Object.assign(new Error("request closed before end"), { status: 400 })));
  });
}

function normalizeDomainList(raw) {
  const arr = Array.isArray(raw) ? raw : String(raw ?? "").split(/[\n,;]+/);
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const clean = String(item ?? "")
      .trim()
      .toLowerCase()
      .replace(/^[a-z]+:\/\//, "")
      .replace(/\/.*$/, "")
      .replace(/:\d+$/, "")
      .replace(/^www\./, "")
      .replace(/^\.+/, "");
    if (!clean || !clean.includes(".") || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function sanitizeConfigPatch(body, { maskedProxySentinel = null } = {}) {
  const patch = {};
  if (typeof body.proxyUrl === "string") {
    const raw = body.proxyUrl.trim();
    if (maskedProxySentinel && raw === maskedProxySentinel) {
      // Unchanged masked sentinel — preserve stored proxy credentials without overwriting.
    } else if (raw === "" || raw.toLowerCase() === "auto") {
      patch.proxyUrl = "";
    } else if (["direct", "none", "off"].includes(raw.toLowerCase())) {
      patch.proxyUrl = "direct";
    } else {
      const normalized = normalizeProxyInput(raw);
      if (!normalized || normalized === "DIRECT") {
        throw Object.assign(
          new Error("代理地址格式无效，请填写如 http://127.0.0.1:7897、socks5://127.0.0.1:10808 或端口号 7890"),
          { status: 400 },
        );
      }
      patch.proxyUrl = normalized;
    }
  }
  if (body.defaultProxyPort !== undefined) {
    const port = Number(body.defaultProxyPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw Object.assign(new Error("默认代理端口必须是 1~65535 之间的整数"), { status: 400 });
    }
    patch.defaultProxyPort = port;
  }
  for (const key of ["fetchTimeoutMs", "perEngineTimeoutMs", "searchBudgetMs"]) {
    if (body[key] !== undefined) {
      const val = Number(body[key]);
      if (!Number.isFinite(val) || val < 1000 || val > 120000) {
        throw Object.assign(new Error(`${key} 必须在 1000~120000 毫秒之间`), { status: 400 });
      }
      patch[key] = Math.round(val);
    }
  }
  if (body.fetchCacheTtlMs !== undefined) {
    const val = Number(body.fetchCacheTtlMs);
    if (!Number.isFinite(val) || val < 0 || val > 3600000) {
      throw Object.assign(new Error("fetchCacheTtlMs 必须在 0~3600000 毫秒之间"), { status: 400 });
    }
    patch.fetchCacheTtlMs = Math.round(val);
  }
  if (Array.isArray(body.engines)) {
    const filtered = [...new Set(body.engines.filter((e) => VALID_ENGINES.has(e)))];
    if (filtered.length === 0) {
      throw Object.assign(new Error("至少保留一个搜索引擎"), { status: 400 });
    }
    patch.engines = filtered;
  }
  if (body.blockedDomains !== undefined) {
    patch.blockedDomains = normalizeDomainList(body.blockedDomains);
  }
  if (body.clearExaApiKey === true) patch.exaApiKey = "";
  else if (typeof body.exaApiKey === "string" && body.exaApiKey.trim() !== "") patch.exaApiKey = body.exaApiKey.trim();

  if (body.clearTavilyApiKey === true) patch.tavilyApiKey = "";
  else if (typeof body.tavilyApiKey === "string" && body.tavilyApiKey.trim() !== "") patch.tavilyApiKey = body.tavilyApiKey.trim();

  for (const key of ["spaExtraction", "boilerplatePruning", "searchHygiene", "hygieneGuidance", "autoTakeover"]) {
    if (typeof body[key] === "boolean") patch[key] = body[key];
  }
  return patch;
}

export function mountSmartWebsearchRoutes(
  host,
  { getSnapshot, proxyResolver, testEngine, restoreOfficialProviders, getConnection, maskedProxySentinel = null, entry: pluginEntry },
) {
  const guard = (request, response) => {
    const conn = typeof getConnection === "function" ? getConnection() : undefined;
    const verdict = checkBridgeAccess(request, conn);
    if (!verdict.ok) {
      sendJson(response, verdict.status, { ok: false, error: verdict.error });
      return false;
    }
    return true;
  };

  const disposers = [
    host.webServer.register({
      kind: "exact",
      path: "/dsh-smart-websearch/status",
      handler: async (request, response) => {
        if (request.method !== "GET") {
          response.writeHead(405, { allow: "GET" });
          response.end();
          return;
        }
        if (!guard(request, response)) return;
        try {
          const detected = sanitizeDetected(await proxyResolver.resolve(false));
          sendJson(response, 200, {
            ok: true,
            ...getSnapshot(),
            detected,
            commonPorts: COMMON_PROXY_PORTS,
          });
        } catch (err) {
          sendJson(response, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      },
    }),
    host.webServer.register({
      kind: "exact",
      path: "/dsh-smart-websearch/probe",
      handler: async (request, response) => {
        if (request.method !== "POST") {
          response.writeHead(405, { allow: "POST" });
          response.end();
          return;
        }
        if (!guard(request, response)) return;
        try {
          proxyResolver.invalidate();
          const detected = sanitizeDetected(await proxyResolver.resolve(true));
          sendJson(response, 200, {
            ok: true,
            ...getSnapshot(),
            detected,
            commonPorts: COMMON_PROXY_PORTS,
          });
        } catch (err) {
          sendJson(response, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      },
    }),
    host.webServer.register({
      kind: "exact",
      path: "/dsh-smart-websearch/config",
      handler: async (request, response) => {
        if (request.method !== "POST") {
          response.writeHead(405, { allow: "POST" });
          response.end();
          return;
        }
        if (!guard(request, response)) return;
        try {
          const body = await readJsonBody(request);
          const patch = sanitizeConfigPatch(body, { maskedProxySentinel });
          const entry = pluginEntry ?? host.fiber?.entry;
          const editor = host.get("configEditor");
          if (entry === undefined || editor === undefined) {
            sendJson(response, 400, { ok: false, error: "当前 profile 不支持通过 ConfigEditor 保存配置" });
            return;
          }
          await editor.edit(entry, (current) => ({ ...(current ?? {}), ...patch }));
          const safePatch = { ...patch };
          if ("proxyUrl" in safePatch) safePatch.proxyUrl = maskProxyUrl(safePatch.proxyUrl);
          if ("exaApiKey" in safePatch) safePatch.exaApiKey = safePatch.exaApiKey ? "***" : "";
          if ("tavilyApiKey" in safePatch) safePatch.tavilyApiKey = safePatch.tavilyApiKey ? "***" : "";
          sendJson(response, 200, { ok: true, patch: safePatch });
        } catch (err) {
          sendJson(response, typeof err?.status === "number" ? err.status : 500, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      },
    }),
    host.webServer.register({
      kind: "exact",
      path: "/dsh-smart-websearch/test",
      handler: async (request, response) => {
        if (request.method !== "POST") {
          response.writeHead(405, { allow: "POST" });
          response.end();
          return;
        }
        if (!guard(request, response)) return;
        try {
          const body = await readJsonBody(request);
          const requested = Array.isArray(body.engines) && body.engines.length > 0
            ? body.engines.filter((e) => TESTABLE_CHANNELS.includes(e))
            : TESTABLE_CHANNELS;
          const query = typeof body.query === "string" && body.query.trim() ? body.query.trim() : "deepseek";
          const results = await Promise.all(requested.map((eng) => testEngine(eng, query)));
          sendJson(response, 200, { ok: true, results, ...getSnapshot() });
        } catch (err) {
          sendJson(response, typeof err?.status === "number" ? err.status : 500, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      },
    }),
    host.webServer.register({
      kind: "exact",
      path: "/dsh-smart-websearch/restore",
      handler: async (request, response) => {
        if (request.method !== "POST") {
          response.writeHead(405, { allow: "POST" });
          response.end();
          return;
        }
        if (!guard(request, response)) return;
        try {
          const res = await restoreOfficialProviders();
          sendJson(response, 200, { ok: true, ...res });
        } catch (err) {
          sendJson(response, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      },
    }),
  ];
  return () => {
    for (const d of disposers) {
      try { d(); } catch {}
    }
  };
}
