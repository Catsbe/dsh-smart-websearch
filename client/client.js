/**
 * dsh-smart-websearch browser half (v0.4.0).
 *
 * Registers a Settings section ("智能联网搜索" / "Smart web search") with:
 *   - Proxy auto-detection status (HTTP & SOCKS5 protocol badges) & quick-fill
 *   - 5-engine toggles (Bing, Baidu, keyless Exa/Tavily, DDG-Lite)
 *   - Timeout / fetch cache / extraction / hygiene controls
 *   - Collapsible advanced config (optional Exa/Tavily API keys + domain blocklist)
 *   - Live domestic/overseas channel tester, per-engine stats, and safe provider restore
 */
window.__ModuleLoader__.load({
  id: "dsh-smart-websearch",
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    const react = require("react");
    const jsxRuntime = require("react/jsx-runtime");
    const jsx = jsxRuntime.jsx;
    const jsxs = jsxRuntime.jsxs;

    const NS = "dsh-smart-websearch";
    const ENGINE_DEFS = [
      { id: "bing", labelZh: "Bing (cn直连/www代理)", labelEn: "Bing (cn direct / www proxy)", badge: "FREE" },
      { id: "baidu", labelZh: "百度 (直连/mu直出)", labelEn: "Baidu (direct)", badge: "FREE" },
      { id: "exa", labelZh: "Exa (免Key匿名MCP/可选Key)", labelEn: "Exa (keyless MCP / opt Key)", badge: "KEYLESS" },
      { id: "tavily", labelZh: "Tavily (免Key/可选Key)", labelEn: "Tavily (keyless / opt Key)", badge: "KEYLESS" },
      { id: "ddg-lite", labelZh: "DuckDuckGo Lite", labelEn: "DuckDuckGo Lite", badge: "FREE" },
    ];

    const zh = {
      nav: "智能联网搜索",
      title: "智能联网搜索与网页抓取 (dsh-smart-websearch v0.4)",
      desc: "短小精悍的大陆网络优化版：协议级代理探测 (HTTP/SOCKS5)、5 引擎 Hedge 对冲、Markdown 协商、SSRF 防护与省 Token 提取。",
      proxyBannerTitle: "为什么建议配置本地代理端口？",
      proxyBannerBody:
        "配置有效代理端口（支持 HTTP 与 SOCKS5，如 Clash 7890 / Verge 7897 / v2rayN 10808·10809）后，海外检索与抓取会更快更稳；国内站点与中文查询仍自动直连。留空则自动探测本地活跃代理，若使用 Clash TUN 或海外直连，未探测到端口时会自动直连，不再白撞死端口。",
      statusHeading: "代理与接管状态",
      activeProxy: "当前生效代理",
      detectSource: "探测来源",
      providerStatus: "DSH 接线状态",
      openPorts: "本机活跃代理端口",
      noOpenPorts: "未探测到常见本地代理端口（将自动走直连 / TUN 模式）",
      probeNow: "重新探测端口",
      probing: "探测中…",
      proxyUrlLabel: "代理地址 (proxyUrl)",
      proxyUrlHint: "留空=自动探测；支持 http://、socks5:// 或直接填端口（如 7890）；填 direct 强制全直连。",
      proxyPlaceholder: "留空自动探测，或输入 7897 / socks5://127.0.0.1:10808",
      quickFill: "快速填入：",
      autoMode: "自动探测",
      directOnly: "仅直连 (direct)",
      enginesLabel: "启用的搜索引擎（至少选 1 个）",
      defaultPortLabel: "优先探测端口 (defaultProxyPort)",
      defaultPortHint: "自动探测时优先尝试该端口，仅在实际监听有效代理协议时使用。",
      fetchTimeoutLabel: "抓取超时 (fetchTimeoutMs, ms)",
      engineTimeoutLabel: "单引擎超时 (perEngineTimeoutMs, ms)",
      searchBudgetLabel: "搜索总预算 (searchBudgetMs, ms)",
      fetchCacheLabel: "抓取短缓存 (fetchCacheTtlMs, ms, 0=关)",
      spaExtractionLabel: "SPA 内嵌数据自动提取（Next.js / Nuxt / JSON-LD）",
      boilerplatePruningLabel: "网页正文去噪（剔除脚本/样式/导航/页脚，支持 Markdown 协商）",
      searchHygieneLabel: "重复搜索提醒（中英文 bigram 相似拦截提醒）",
      hygieneGuidanceLabel: "注入系统提示词引导（源头减少重复搜索）",
      autoTakeoverLabel: "启动时自动接管出厂默认提供方（不抢占第三方显式选择）",
      advancedTitle: "高级选项（可选 Exa / Tavily Key 与域名黑名单）",
      exaKeyLabel: "Exa API Key（可选，留空走免费匿名 MCP）",
      tavilyKeyLabel: "Tavily API Key（可选，留空走免费 keyless）",
      keySetPlaceholder: "已配置（留空保持不变，输入新值可覆盖）",
      keyBlankPlaceholder: "留空即可免费使用，或填入 API Key 提升额度",
      clearKey: "清除已存 Key",
      blockedDomainsLabel: "域名黑名单 (blockedDomains，每行或逗号分隔)",
      blockedPlaceholder: "例如：csdn.net\nexample-spam.com",
      save: "保存配置",
      saving: "正在保存…",
      saved: "配置已保存并热重载生效。",
      loadFailed: "读取配置失败：",
      saveFailed: "保存失败：",
      refresh: "刷新",
      directLabel: "直连 / TUN（无代理）",
      diagHeading: "连通测试与引擎统计",
      runTest: "一键测试国内 & 海外通道",
      testing: "正在并发实测…",
      restoreBtn: "恢复官方默认提供方",
      restoring: "正在恢复…",
      restored: "已恢复官方默认提供方（禁用插件不会报错）。",
      restoreNoop: "当前已非本插件接管，无需恢复。",
      colEngine: "引擎",
      colCalls: "调用",
      colOk: "成功",
      colFail: "失败",
      colAvgMs: "均耗",
      colState: "状态",
      stateOk: "正常",
      stateCooling: "冷却中",
      reasonEmpty: "连续空结果",
      reasonBotWall: "反爬验证",
      reasonQuota: "配额用尽",
      reasonAuth: "鉴权失败",
      noStats: "本会话尚未产生检索记录，点击右侧按钮可立即测试各通道。",
    };

    const en = {
      nav: "Smart web search",
      title: "Smart web search & fetch (dsh-smart-websearch v0.4)",
      desc: "Lean web search & fetch: protocol-level HTTP/SOCKS5 proxy detection, 5-engine hedge, Markdown negotiation, SSRF guard, and SPA recovery.",
      proxyBannerTitle: "Why configure a local proxy port?",
      proxyBannerBody:
        "With an active local HTTP/SOCKS5 proxy (Clash 7890, Verge 7897, v2rayN 10808/10809), overseas search & fetch are fast and reliable while domestic sites stay direct. If none is detected, it falls back cleanly to direct / TUN without hitting dead ports.",
      statusHeading: "Proxy & Provider Status",
      activeProxy: "Active proxy",
      detectSource: "Source",
      providerStatus: "DSH wiring",
      openPorts: "Active local proxy ports",
      noOpenPorts: "No common local proxy ports detected (direct / TUN mode)",
      probeNow: "Re-detect ports",
      probing: "Probing…",
      proxyUrlLabel: "Proxy URL (proxyUrl)",
      proxyUrlHint: "Blank = auto-detect; supports http://, socks5://, or port (e.g. 7890); 'direct' disables proxy.",
      proxyPlaceholder: "Blank for auto-detect, or 7897 / socks5://127.0.0.1:10808",
      quickFill: "Quick fill:",
      autoMode: "Auto-detect",
      directOnly: "Direct only",
      enginesLabel: "Enabled search engines (at least 1)",
      defaultPortLabel: "Preferred probe port (defaultProxyPort)",
      defaultPortHint: "Probed first during auto-detect; used only when actually listening.",
      fetchTimeoutLabel: "Fetch timeout (fetchTimeoutMs, ms)",
      engineTimeoutLabel: "Per-engine timeout (perEngineTimeoutMs, ms)",
      searchBudgetLabel: "Total search budget (searchBudgetMs, ms)",
      fetchCacheLabel: "Fetch cache TTL (fetchCacheTtlMs, ms, 0=off)",
      spaExtractionLabel: "Extract embedded SPA JSON (Next.js / Nuxt / JSON-LD)",
      boilerplatePruningLabel: "Prune HTML boilerplate & prefer Accept: text/markdown",
      searchHygieneLabel: "Search-hygiene reminders (CJK + EN similarity check)",
      hygieneGuidanceLabel: "Inject system prompt guidance (reduce duplicate searches)",
      autoTakeoverLabel: "Auto-takeover factory-default DSH web providers on startup",
      advancedTitle: "Advanced (Optional Exa / Tavily Keys & Domain Blocklist)",
      exaKeyLabel: "Exa API Key (optional; blank uses keyless MCP)",
      tavilyKeyLabel: "Tavily API Key (optional; blank uses keyless tier)",
      keySetPlaceholder: "Configured (leave blank to keep, or enter new key)",
      keyBlankPlaceholder: "Leave blank for free tier, or enter API Key",
      clearKey: "Clear saved key",
      blockedDomainsLabel: "Domain blocklist (one per line or comma-separated)",
      blockedPlaceholder: "e.g.\nexample-spam.com",
      save: "Save settings",
      saving: "Saving…",
      saved: "Settings saved and applied.",
      loadFailed: "Failed to load settings: ",
      saveFailed: "Failed to save: ",
      refresh: "Refresh",
      directLabel: "Direct / TUN (no proxy)",
      diagHeading: "Channel Probe & Engine Stats",
      runTest: "Test CN & Overseas Channels",
      testing: "Testing…",
      restoreBtn: "Restore Official Providers",
      restoring: "Restoring…",
      restored: "Restored official DSH web providers.",
      restoreNoop: "Providers are not currently pointed at this plugin.",
      colEngine: "Engine",
      colCalls: "Calls",
      colOk: "OK",
      colFail: "Fail",
      colAvgMs: "Avg",
      colState: "State",
      stateOk: "OK",
      stateCooling: "Cooling",
      reasonEmpty: "repeated empty results",
      reasonBotWall: "bot wall",
      reasonQuota: "quota exhausted",
      reasonAuth: "auth failed",
      noStats: "No searches recorded yet in this session. Click the test button to verify channels.",
    };

    const cardStyle = {
      border: "1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.22))",
      borderRadius: "10px",
      padding: "14px 16px",
      background: "var(--dsw-alias-bg-secondary, rgba(128,128,128,0.05))",
      marginBottom: "14px",
    };

    const inputStyle = {
      width: "100%",
      boxSizing: "border-box",
      padding: "8px 10px",
      borderRadius: "8px",
      border: "1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.28))",
      background: "var(--dsw-alias-bg-primary, transparent)",
      color: "var(--dsw-alias-text-primary, inherit)",
      fontSize: "13px",
    };

    function btnStyle(primary, disabled) {
      return {
        padding: "7px 14px",
        borderRadius: "8px",
        border: primary ? "none" : "1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.28))",
        background: primary ? "var(--dsw-alias-accent, #2563EB)" : "transparent",
        color: primary ? "#FFFFFF" : "var(--dsw-alias-text-primary, inherit)",
        fontSize: "13px",
        fontWeight: 500,
        cursor: disabled ? "not-allowed" : "pointer",
        opacity: disabled ? 0.6 : 1,
      };
    }

    function chipStyle(active) {
      return {
        padding: "4px 10px",
        borderRadius: "999px",
        border: active
          ? "1px solid var(--dsw-alias-accent, #2563EB)"
          : "1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.28))",
        background: active ? "rgba(37, 99, 235, 0.12)" : "transparent",
        color: "var(--dsw-alias-text-primary, inherit)",
        fontSize: "12px",
        cursor: "pointer",
      };
    }

    function badgeStyle(color) {
      return {
        display: "inline-block",
        marginLeft: "6px",
        padding: "1px 6px",
        borderRadius: "999px",
        fontSize: "11px",
        fontWeight: 600,
        background: color === "green" ? "rgba(22, 163, 74, 0.14)" : "rgba(37, 99, 235, 0.14)",
        color: color === "green" ? "#16a34a" : "#2563eb",
      };
    }

    function SmartWebsearchSection({ t }) {
      const [loading, setLoading] = react.useState(true);
      const [probing, setProbing] = react.useState(false);
      const [saving, setSaving] = react.useState(false);
      const [testing, setTesting] = react.useState(false);
      const [restoring, setRestoring] = react.useState(false);
      const [notice, setNotice] = react.useState(null);
      const [detected, setDetected] = react.useState(null);
      const [stats, setStats] = react.useState([]);
      const [providerStatus, setProviderStatus] = react.useState(null);
      const [testResults, setTestResults] = react.useState(null);
      const [keyFlags, setKeyFlags] = react.useState({ hasExaApiKey: false, hasTavilyApiKey: false });
      const [form, setForm] = react.useState({
        proxyUrl: "",
        defaultProxyPort: "7890",
        engines: ["bing", "baidu", "exa", "tavily", "ddg-lite"],
        fetchTimeoutMs: "20000",
        perEngineTimeoutMs: "10000",
        searchBudgetMs: "16000",
        fetchCacheTtlMs: "180000",
        spaExtraction: true,
        boilerplatePruning: true,
        searchHygiene: true,
        hygieneGuidance: true,
        autoTakeover: true,
        exaApiKey: "",
        tavilyApiKey: "",
        clearExaApiKey: false,
        clearTavilyApiKey: false,
        blockedDomainsText: "",
      });

      const applyPayload = (data) => {
        if (data.detected) setDetected(data.detected);
        if (Array.isArray(data.engineStats)) setStats(data.engineStats);
        if (data.providerStatus) setProviderStatus(data.providerStatus);
        if (data.config) {
          const c = data.config;
          setKeyFlags({ hasExaApiKey: Boolean(c.hasExaApiKey), hasTavilyApiKey: Boolean(c.hasTavilyApiKey) });
          setForm({
            proxyUrl: String(c.proxyUrl ?? ""),
            defaultProxyPort: String(c.defaultProxyPort ?? 7890),
            engines: Array.isArray(c.engines) && c.engines.length > 0 ? c.engines : ["bing", "baidu", "exa", "tavily", "ddg-lite"],
            fetchTimeoutMs: String(c.fetchTimeoutMs ?? 20000),
            perEngineTimeoutMs: String(c.perEngineTimeoutMs ?? 10000),
            searchBudgetMs: String(c.searchBudgetMs ?? 16000),
            fetchCacheTtlMs: String(c.fetchCacheTtlMs ?? 180000),
            spaExtraction: c.spaExtraction !== false,
            boilerplatePruning: c.boilerplatePruning !== false,
            searchHygiene: c.searchHygiene !== false,
            hygieneGuidance: c.hygieneGuidance !== false,
            autoTakeover: c.autoTakeover !== false,
            exaApiKey: "",
            tavilyApiKey: "",
            clearExaApiKey: false,
            clearTavilyApiKey: false,
            blockedDomainsText: Array.isArray(c.blockedDomains) ? c.blockedDomains.join("\n") : "",
          });
        }
      };

      const load = async ({ silent = false } = {}) => {
        if (!silent) setLoading(true);
        try {
          const res = await fetch("/dsh-smart-websearch/status", { credentials: "same-origin" });
          const data = await res.json();
          if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
          applyPayload(data);
        } catch (err) {
          if (!silent) setNotice({ kind: "error", text: `${t("loadFailed")}${err.message || err}` });
        } finally {
          if (!silent) setLoading(false);
        }
      };

      react.useEffect(() => { void load(); }, []);

      const handleProbe = async () => {
        setProbing(true);
        setNotice(null);
        try {
          const res = await fetch("/dsh-smart-websearch/probe", { method: "POST", credentials: "same-origin" });
          const data = await res.json();
          if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
          if (data.detected) setDetected(data.detected);
        } catch (err) {
          setNotice({ kind: "error", text: `${t("loadFailed")}${err.message || err}` });
        } finally {
          setProbing(false);
        }
      };

      const handleTest = async () => {
        setTesting(true);
        setNotice(null);
        try {
          const res = await fetch("/dsh-smart-websearch/test", {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({}),
          });
          const data = await res.json();
          if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
          setTestResults(data.results || []);
          if (Array.isArray(data.engineStats)) setStats(data.engineStats);
        } catch (err) {
          setNotice({ kind: "error", text: String(err.message || err) });
        } finally {
          setTesting(false);
        }
      };

      const handleRestore = async () => {
        setRestoring(true);
        setNotice(null);
        try {
          const res = await fetch("/dsh-smart-websearch/restore", { method: "POST", credentials: "same-origin" });
          const data = await res.json();
          if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
          if (data.status) setProviderStatus(data.status);
          setNotice({ kind: "success", text: data.changed ? t("restored") : t("restoreNoop") });
          setTimeout(() => { void load({ silent: true }); }, 600);
        } catch (err) {
          setNotice({ kind: "error", text: String(err.message || err) });
        } finally {
          setRestoring(false);
        }
      };

      const handleSave = async (ev) => {
        ev.preventDefault();
        setSaving(true);
        setNotice(null);
        try {
          const payload = {
            proxyUrl: form.proxyUrl.trim(),
            defaultProxyPort: Number(form.defaultProxyPort),
            engines: form.engines,
            fetchTimeoutMs: Number(form.fetchTimeoutMs),
            perEngineTimeoutMs: Number(form.perEngineTimeoutMs),
            searchBudgetMs: Number(form.searchBudgetMs),
            fetchCacheTtlMs: Number(form.fetchCacheTtlMs),
            spaExtraction: Boolean(form.spaExtraction),
            boilerplatePruning: Boolean(form.boilerplatePruning),
            searchHygiene: Boolean(form.searchHygiene),
            hygieneGuidance: Boolean(form.hygieneGuidance),
            autoTakeover: Boolean(form.autoTakeover),
            blockedDomains: form.blockedDomainsText,
            clearExaApiKey: form.clearExaApiKey,
            clearTavilyApiKey: form.clearTavilyApiKey,
            ...(form.exaApiKey.trim() ? { exaApiKey: form.exaApiKey.trim() } : {}),
            ...(form.tavilyApiKey.trim() ? { tavilyApiKey: form.tavilyApiKey.trim() } : {}),
          };
          const res = await fetch("/dsh-smart-websearch/config", {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          });
          const data = await res.json();
          if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
          setNotice({ kind: "success", text: t("saved") });
          setTimeout(() => { void load({ silent: true }); }, 750);
        } catch (err) {
          setNotice({ kind: "error", text: `${t("saveFailed")}${err.message || err}` });
        } finally {
          setSaving(false);
        }
      };

      const toggleEngine = (id) => {
        const has = form.engines.includes(id);
        if (has && form.engines.length <= 1) return;
        setForm({ ...form, engines: has ? form.engines.filter((x) => x !== id) : [...form.engines, id] });
      };

      const openPorts = detected?.openPorts ?? [];
      const activeUrl = detected?.url || t("directLabel");
      const langZh = t("nav") === "智能联网搜索";

      return jsxs("div", {
        style: { maxWidth: "780px", fontSize: "13px", lineHeight: 1.55 },
        children: [
          jsxs("div", {
            style: { marginBottom: "14px" },
            children: [
              jsx("h3", { style: { margin: "0 0 4px 0", fontSize: "16px", fontWeight: 600 }, children: t("title") }),
              jsx("div", { style: { color: "var(--dsw-alias-text-secondary, #6b7280)" }, children: t("desc") }),
            ],
          }),

          jsxs("div", {
            style: { ...cardStyle, borderColor: "rgba(37, 99, 235, 0.35)", background: "rgba(37, 99, 235, 0.06)" },
            children: [
              jsx("div", { style: { fontWeight: 600, marginBottom: "4px" }, children: t("proxyBannerTitle") }),
              jsx("div", { style: { color: "var(--dsw-alias-text-secondary, inherit)" }, children: t("proxyBannerBody") }),
            ],
          }),

          jsxs("div", {
            style: cardStyle,
            children: [
              jsxs("div", {
                style: { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px", gap: "8px" },
                children: [
                  jsx("div", { style: { fontWeight: 600 }, children: t("statusHeading") }),
                  jsx("button", { type: "button", disabled: probing || loading, onClick: handleProbe, style: btnStyle(false, probing || loading), children: probing ? t("probing") : t("probeNow") }),
                ],
              }),
              jsxs("div", {
                style: { display: "grid", gap: "4px" },
                children: [
                  jsxs("div", {
                    children: [
                      jsx("strong", { children: `${t("activeProxy")}: ` }),
                      jsx("code", { children: activeUrl }),
                      detected?.protocol ? jsx("span", { style: badgeStyle("blue"), children: detected.protocol.toUpperCase() }) : null,
                    ],
                  }),
                  jsxs("div", { children: [jsx("strong", { children: `${t("detectSource")}: ` }), jsx("span", { children: detected?.source || "—" })] }),
                  providerStatus ? jsxs("div", {
                    children: [
                      jsx("strong", { children: `${t("providerStatus")}: ` }),
                      jsx("code", { children: `search=${providerStatus.searchProvider || "unset"} | fetch=${providerStatus.fetchProvider || "unset"}` }),
                    ],
                  }) : null,
                  jsxs("div", {
                    style: { marginTop: "4px" },
                    children: [
                      jsx("strong", { children: `${t("openPorts")}: ` }),
                      openPorts.length > 0
                        ? openPorts.map((p) => jsx("span", {
                            style: {
                              display: "inline-block", marginRight: "6px", marginTop: "4px", padding: "2px 8px",
                              borderRadius: "999px", border: "1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.28))", fontSize: "12px",
                            },
                            children: `${p.port} (${p.label}${p.protocols?.length ? ` · ${p.protocols.join("/")}` : ""})`,
                          }, p.port))
                        : jsx("span", { style: { color: "var(--dsw-alias-text-secondary, #6b7280)" }, children: t("noOpenPorts") }),
                    ],
                  }),
                ],
              }),
            ],
          }),

          notice ? jsx("div", {
            style: {
              ...cardStyle,
              borderColor: notice.kind === "error" ? "rgba(220, 38, 38, 0.45)" : "rgba(22, 163, 74, 0.45)",
              background: notice.kind === "error" ? "rgba(220, 38, 38, 0.08)" : "rgba(22, 163, 74, 0.08)",
            },
            children: notice.text,
          }) : null,

          jsxs("form", {
            onSubmit: handleSave,
            style: cardStyle,
            children: [
              jsxs("div", {
                style: { marginBottom: "14px" },
                children: [
                  jsx("label", { style: { display: "block", fontWeight: 600, marginBottom: "4px" }, children: t("proxyUrlLabel") }),
                  jsx("input", { type: "text", value: form.proxyUrl, placeholder: t("proxyPlaceholder"), onChange: (e) => setForm({ ...form, proxyUrl: e.target.value }), style: inputStyle }),
                  jsx("div", { style: { fontSize: "12px", color: "var(--dsw-alias-text-secondary, #6b7280)", marginTop: "4px" }, children: t("proxyUrlHint") }),
                  jsxs("div", {
                    style: { display: "flex", flexWrap: "wrap", gap: "6px", alignItems: "center", marginTop: "8px" },
                    children: [
                      jsx("span", { style: { fontSize: "12px", color: "var(--dsw-alias-text-secondary, #6b7280)" }, children: t("quickFill") }),
                      jsx("button", { type: "button", style: chipStyle(form.proxyUrl === ""), onClick: () => setForm({ ...form, proxyUrl: "" }), children: t("autoMode") }),
                      jsx("button", { type: "button", style: chipStyle(form.proxyUrl.includes(":7897")), onClick: () => setForm({ ...form, proxyUrl: "http://127.0.0.1:7897" }), children: "7897 (Clash Verge)" }),
                      jsx("button", { type: "button", style: chipStyle(form.proxyUrl.includes(":7890")), onClick: () => setForm({ ...form, proxyUrl: "http://127.0.0.1:7890" }), children: "7890 (Clash)" }),
                      jsx("button", { type: "button", style: chipStyle(form.proxyUrl.includes(":10809")), onClick: () => setForm({ ...form, proxyUrl: "http://127.0.0.1:10809" }), children: "10809 (v2rayN HTTP)" }),
                      jsx("button", { type: "button", style: chipStyle(form.proxyUrl.includes(":10808")), onClick: () => setForm({ ...form, proxyUrl: "socks5://127.0.0.1:10808" }), children: "10808 (SOCKS5)" }),
                      jsx("button", { type: "button", style: chipStyle(form.proxyUrl.includes(":1080")), onClick: () => setForm({ ...form, proxyUrl: "socks5://127.0.0.1:1080" }), children: "1080 (SOCKS5)" }),
                      jsx("button", { type: "button", style: chipStyle(form.proxyUrl === "direct"), onClick: () => setForm({ ...form, proxyUrl: "direct" }), children: t("directOnly") }),
                    ],
                  }),
                ],
              }),

              jsxs("div", {
                style: { marginBottom: "14px" },
                children: [
                  jsx("div", { style: { fontWeight: 600, marginBottom: "6px" }, children: t("enginesLabel") }),
                  jsx("div", {
                    style: { display: "flex", flexWrap: "wrap", gap: "8px" },
                    children: ENGINE_DEFS.map((eng) => jsxs("label", {
                      style: {
                        display: "flex", alignItems: "center", gap: "6px", padding: "5px 10px", borderRadius: "8px",
                        border: "1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.28))", cursor: "pointer",
                      },
                      children: [
                        jsx("input", { type: "checkbox", checked: form.engines.includes(eng.id), onChange: () => toggleEngine(eng.id) }),
                        jsx("span", { children: langZh ? eng.labelZh : eng.labelEn }),
                        jsx("span", { style: badgeStyle(eng.badge === "FREE" ? "green" : "blue"), children: eng.badge }),
                      ],
                    }, eng.id)),
                  }),
                ],
              }),

              jsxs("div", {
                style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: "12px", marginBottom: "14px" },
                children: [
                  jsxs("div", {
                    children: [
                      jsx("label", { style: { display: "block", fontWeight: 600, marginBottom: "4px" }, children: t("defaultPortLabel") }),
                      jsx("input", { type: "number", min: 1, max: 65535, value: form.defaultProxyPort, onChange: (e) => setForm({ ...form, defaultProxyPort: e.target.value }), style: inputStyle }),
                      jsx("div", { style: { fontSize: "12px", color: "var(--dsw-alias-text-secondary, #6b7280)", marginTop: "3px" }, children: t("defaultPortHint") }),
                    ],
                  }),
                  jsxs("div", {
                    children: [
                      jsx("label", { style: { display: "block", fontWeight: 600, marginBottom: "4px" }, children: t("fetchTimeoutLabel") }),
                      jsx("input", { type: "number", min: 1000, max: 120000, step: 1000, value: form.fetchTimeoutMs, onChange: (e) => setForm({ ...form, fetchTimeoutMs: e.target.value }), style: inputStyle }),
                    ],
                  }),
                  jsxs("div", {
                    children: [
                      jsx("label", { style: { display: "block", fontWeight: 600, marginBottom: "4px" }, children: t("engineTimeoutLabel") }),
                      jsx("input", { type: "number", min: 1000, max: 120000, step: 1000, value: form.perEngineTimeoutMs, onChange: (e) => setForm({ ...form, perEngineTimeoutMs: e.target.value }), style: inputStyle }),
                    ],
                  }),
                  jsxs("div", {
                    children: [
                      jsx("label", { style: { display: "block", fontWeight: 600, marginBottom: "4px" }, children: t("searchBudgetLabel") }),
                      jsx("input", { type: "number", min: 1000, max: 120000, step: 1000, value: form.searchBudgetMs, onChange: (e) => setForm({ ...form, searchBudgetMs: e.target.value }), style: inputStyle }),
                    ],
                  }),
                  jsxs("div", {
                    children: [
                      jsx("label", { style: { display: "block", fontWeight: 600, marginBottom: "4px" }, children: t("fetchCacheLabel") }),
                      jsx("input", { type: "number", min: 0, max: 3600000, step: 30000, value: form.fetchCacheTtlMs, onChange: (e) => setForm({ ...form, fetchCacheTtlMs: e.target.value }), style: inputStyle }),
                    ],
                  }),
                ],
              }),

              jsxs("div", {
                style: { display: "grid", gap: "8px", marginBottom: "14px" },
                children: [
                  jsxs("label", { style: { display: "flex", alignItems: "center", gap: "8px", cursor: "pointer" }, children: [jsx("input", { type: "checkbox", checked: form.spaExtraction, onChange: (e) => setForm({ ...form, spaExtraction: e.target.checked }) }), jsx("span", { children: t("spaExtractionLabel") })] }),
                  jsxs("label", { style: { display: "flex", alignItems: "center", gap: "8px", cursor: "pointer" }, children: [jsx("input", { type: "checkbox", checked: form.boilerplatePruning, onChange: (e) => setForm({ ...form, boilerplatePruning: e.target.checked }) }), jsx("span", { children: t("boilerplatePruningLabel") })] }),
                  jsxs("label", { style: { display: "flex", alignItems: "center", gap: "8px", cursor: "pointer" }, children: [jsx("input", { type: "checkbox", checked: form.searchHygiene, onChange: (e) => setForm({ ...form, searchHygiene: e.target.checked }) }), jsx("span", { children: t("searchHygieneLabel") })] }),
                  jsxs("label", { style: { display: "flex", alignItems: "center", gap: "8px", cursor: "pointer" }, children: [jsx("input", { type: "checkbox", checked: form.hygieneGuidance, onChange: (e) => setForm({ ...form, hygieneGuidance: e.target.checked }) }), jsx("span", { children: t("hygieneGuidanceLabel") })] }),
                  jsxs("label", { style: { display: "flex", alignItems: "center", gap: "8px", cursor: "pointer" }, children: [jsx("input", { type: "checkbox", checked: form.autoTakeover, onChange: (e) => setForm({ ...form, autoTakeover: e.target.checked }) }), jsx("span", { children: t("autoTakeoverLabel") })] }),
                ],
              }),

              jsxs("details", {
                style: { marginBottom: "16px", padding: "8px 10px", borderRadius: "8px", border: "1px dashed var(--dsw-alias-border-primary, rgba(128,128,128,0.28))" },
                children: [
                  jsx("summary", { style: { cursor: "pointer", fontWeight: 600 }, children: t("advancedTitle") }),
                  jsxs("div", {
                    style: { display: "grid", gap: "10px", marginTop: "10px" },
                    children: [
                      jsxs("div", {
                        children: [
                          jsx("label", { style: { display: "block", fontWeight: 600, marginBottom: "4px" }, children: t("exaKeyLabel") }),
                          jsx("input", { type: "password", value: form.exaApiKey, placeholder: keyFlags.hasExaApiKey ? t("keySetPlaceholder") : t("keyBlankPlaceholder"), onChange: (e) => setForm({ ...form, exaApiKey: e.target.value, clearExaApiKey: false }), style: inputStyle }),
                          keyFlags.hasExaApiKey ? jsxs("label", { style: { display: "inline-flex", alignItems: "center", gap: "6px", marginTop: "4px", fontSize: "12px", cursor: "pointer" }, children: [jsx("input", { type: "checkbox", checked: form.clearExaApiKey, onChange: (e) => setForm({ ...form, clearExaApiKey: e.target.checked }) }), jsx("span", { children: t("clearKey") })] }) : null,
                        ],
                      }),
                      jsxs("div", {
                        children: [
                          jsx("label", { style: { display: "block", fontWeight: 600, marginBottom: "4px" }, children: t("tavilyKeyLabel") }),
                          jsx("input", { type: "password", value: form.tavilyApiKey, placeholder: keyFlags.hasTavilyApiKey ? t("keySetPlaceholder") : t("keyBlankPlaceholder"), onChange: (e) => setForm({ ...form, tavilyApiKey: e.target.value, clearTavilyApiKey: false }), style: inputStyle }),
                          keyFlags.hasTavilyApiKey ? jsxs("label", { style: { display: "inline-flex", alignItems: "center", gap: "6px", marginTop: "4px", fontSize: "12px", cursor: "pointer" }, children: [jsx("input", { type: "checkbox", checked: form.clearTavilyApiKey, onChange: (e) => setForm({ ...form, clearTavilyApiKey: e.target.checked }) }), jsx("span", { children: t("clearKey") })] }) : null,
                        ],
                      }),
                      jsxs("div", {
                        children: [
                          jsx("label", { style: { display: "block", fontWeight: 600, marginBottom: "4px" }, children: t("blockedDomainsLabel") }),
                          jsx("textarea", { rows: 3, value: form.blockedDomainsText, placeholder: t("blockedPlaceholder"), onChange: (e) => setForm({ ...form, blockedDomainsText: e.target.value }), style: inputStyle }),
                        ],
                      }),
                    ],
                  }),
                ],
              }),

              jsxs("div", {
                style: { display: "flex", gap: "8px", flexWrap: "wrap" },
                children: [
                  jsx("button", { type: "submit", disabled: saving || loading, style: btnStyle(true, saving || loading), children: saving ? t("saving") : t("save") }),
                  jsx("button", { type: "button", disabled: loading, onClick: () => void load(), style: btnStyle(false, loading), children: t("refresh") }),
                  jsx("button", { type: "button", disabled: restoring || loading, onClick: handleRestore, style: btnStyle(false, restoring || loading), children: restoring ? t("restoring") : t("restoreBtn") }),
                ],
              }),
            ],
          }),

          jsxs("div", {
            style: cardStyle,
            children: [
              jsxs("div", {
                style: { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "10px", gap: "8px" },
                children: [
                  jsx("div", { style: { fontWeight: 600 }, children: t("diagHeading") }),
                  jsx("button", { type: "button", disabled: testing || loading, onClick: handleTest, style: btnStyle(false, testing || loading), children: testing ? t("testing") : t("runTest") }),
                ],
              }),
              testResults ? jsx("div", {
                style: { display: "grid", gap: "6px", marginBottom: "10px" },
                children: testResults.map((r) => jsxs("div", {
                  style: {
                    padding: "6px 10px", borderRadius: "8px", fontSize: "12px",
                    background: r.ok ? "rgba(22, 163, 74, 0.08)" : "rgba(220, 38, 38, 0.08)",
                    border: `1px solid ${r.ok ? "rgba(22, 163, 74, 0.35)" : "rgba(220, 38, 38, 0.35)"}`,
                  },
                  children: [
                    jsx("strong", { children: r.engine }),
                    ` · ${r.ok ? `OK (${r.count} 条, ${r.ms}ms, ${r.viaProxy})` : `FAIL (${r.ms}ms): ${r.error || "0 results"}`}`,
                  ],
                }, r.engine)),
              }) : null,
              stats.length > 0
                ? jsx("table", {
                    style: { width: "100%", borderCollapse: "collapse", fontSize: "12px" },
                    children: [
                      jsx("thead", {
                        children: jsxs("tr", {
                          style: { textAlign: "left", borderBottom: "1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.22))" },
                          children: [
                            jsx("th", { style: { padding: "4px 6px" }, children: t("colEngine") }),
                            jsx("th", { style: { padding: "4px 6px" }, children: t("colCalls") }),
                            jsx("th", { style: { padding: "4px 6px" }, children: t("colOk") }),
                            jsx("th", { style: { padding: "4px 6px" }, children: t("colFail") }),
                            jsx("th", { style: { padding: "4px 6px" }, children: t("colAvgMs") }),
                            jsx("th", { style: { padding: "4px 6px" }, children: t("colState") }),
                          ],
                        }),
                      }, "head"),
                      jsx("tbody", {
                        children: stats.map((s) => jsxs("tr", {
                          style: { borderBottom: "1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.12))" },
                          children: [
                            jsx("td", { style: { padding: "4px 6px" }, children: jsx("code", { children: s.name }) }),
                            jsx("td", { style: { padding: "4px 6px" }, children: s.calls }),
                            jsx("td", { style: { padding: "4px 6px" }, children: s.ok }),
                            jsx("td", { style: { padding: "4px 6px" }, children: s.fail }),
                            jsx("td", { style: { padding: "4px 6px" }, children: `${s.avgMs}ms` }),
                            jsx("td", {
                              style: { padding: "4px 6px" },
                              children: s.coolingMs !== 0
                                ? `${t("stateCooling")} (${s.cooldownReason === "empty" ? t("reasonEmpty")
                                  : s.cooldownReason === "bot-wall" ? t("reasonBotWall")
                                  : s.cooldownReason === "quota" ? t("reasonQuota")
                                  : s.cooldownReason === "auth" ? t("reasonAuth")
                                  : (s.cooldownReason || "wait")})`
                                : t("stateOk"),
                            }),
                          ],
                        }, s.name)),
                      }, "body"),
                    ],
                  })
                : jsx("div", { style: { fontSize: "12px", color: "var(--dsw-alias-text-secondary, #6b7280)" }, children: t("noStats") }),
            ],
          }),
        ],
      });
    }

    const name = "dsh-smart-websearch";
    const inject = ["slots", "locale"];

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-smart-websearch: dictionaries");
      const t = ctx.locale.bind(NS);
      ctx.slots.inject("settings.section", () => ctx.slots.register({
        name: "settings.section",
        id: "smart-websearch",
        order: 62,
        label: () => t("nav"),
        locale: NS,
        inject: () => ({ t }),
      }, SmartWebsearchSection));
    }

    exports.name = name;
    exports.inject = inject;
    exports.apply = apply;
    return module.exports;
  },
});
