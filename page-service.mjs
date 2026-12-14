// Local HTTP service for the plugin's own Magpie window page. Magpie's
// plugin-page frame cannot call the host or fetch the network, so its page
// redirects here; this document serves the chart and runs the two channel
// operations. Nothing listens outside the machine, writes usage.jsonl or
// exposes a proxy credential.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { PROVIDER } from "./models.mjs";
import { authAccountScope, describeAccountProxy, readMagpieProxies, readZenFreeAccounts, syncProxyAccounts } from "./magpie-proxies.mjs";
import { isPausedSlot, readClashSubscriptions } from "./clash-subscriptions.mjs";
import { accountHealth, coolingScopes, cooldownText, cooldownTextZh, readHealth } from "./proxy-health.mjs";
import { buildDoctorReport, doctorFindingText, formatDoctorReport } from "./doctor.mjs";
import { accountTokenStats, refreshTokenPanelData } from "./usage-stats.mjs";
import { dashboardUsage } from "./usage-history.mjs";
import { captureBindings } from "./binding-history.mjs";
import { readSubscriptionLogs } from "./subscription-logs.mjs";

const DEFAULT_PORT = 34897;
const run = promisify(execFile);
const moduleDir = typeof import.meta.dir === "string" ? import.meta.dir : dirname(fileURLToPath(import.meta.url));

// The host loads the plugin once, but a host can answer many hooks. Keep one
// listener per host process; a host restart ends it with the process.
const state = (globalThis.__zenFreePageService ??= { server: null, port: 0, started: false, magpieDir: "", input: {} });

function headers() {
  return {
    // A page's service is shown inside Magpie's window. `*` alone does not
    // cover wails:// on macOS/Linux, so name that scheme too.
    "content-security-policy": "frame-ancestors 'self' * wails:",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "cache-control": "no-store",
  };
}

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    ...headers(),
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

// Unlike Magpie's plugin-page frame, the dashboard is served by our own
// service and may call its JSON API with fetch. Keep frame-ancestors open to
// the window that embedded the page, including wails:// on macOS/Linux.
function dashboardHeaders() {
  return {
    ...headers(),
    "content-security-policy": [
      "frame-ancestors 'self' * wails:",
      "default-src * data:",
      "script-src * 'unsafe-inline'",
      "style-src * 'unsafe-inline'",
      "connect-src *",
      "img-src * data:",
    ].join("; "),
  };
}

function text(res, status, value) {
  const body = String(value);
  res.writeHead(status, {
    ...headers(),
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function portOf(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n < 65_536 ? n : DEFAULT_PORT;
}

function proxyOptions(magpieDir, lang = "en") {
  const isZh = lang === "zh" || lang === "zh-TW";
  const { proxies } = readMagpieProxies(magpieDir);
  const ipByHost = new Map();
  for (const sub of readClashSubscriptions(magpieDir)) {
    for (const node of sub.nodes || []) {
      if (!node?.healthy || !node.exitIp || !node.bindingProxyRef) continue;
      try {
        ipByHost.set(new URL(node.bindingProxyRef).hostname, String(node.exitIp));
      } catch {}
    }
  }
  const rows = proxies.map((p) => {
    let host = "";
    try { host = p.url ? new URL(p.url).hostname : ""; } catch {}
    const exitIp = ipByHost.get(host) || "";
    return {
      id: p.id,
      ref: p.ref,
      name: p.name,
      address: host,
      exitIp,
      isGroup: !!p.isGroup,
      memberCount: Number(p.memberCount) || 0,
      dedupeKey: exitIp || host || p.id,
    };
  });
  const seen = new Set();
  for (const row of rows) {
    row.defaultSelected = !seen.has(row.dedupeKey);
    seen.add(row.dedupeKey);
  }
  return {
    proxies: rows,
    defaults: rows.filter((r) => r.defaultSelected).length,
    label: isZh ? "默认仅勾选去重后的代理" : "Only deduplicated proxies are selected by default",
  };
}

async function jsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) break;
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return {}; }
}

function accountSummary(magpieDir, lang = "en") {
  const now = Date.now();
  const isZh = lang === "zh" || lang === "zh-TW";
  const accounts = readZenFreeAccounts(magpieDir, PROVIDER);
  const health = readHealth(magpieDir);
  const cooling = new Set(coolingScopes(health, now).map((x) => String(x)));
  const subs = readClashSubscriptions(magpieDir);
  const proxies = readMagpieProxies(magpieDir).proxies;
  const paused = new Set();
  for (const sub of subs) {
    for (const slot of sub.slots || []) if (isPausedSlot(slot) && slot.slotKey) paused.add(String(slot.slotKey));
  }
  const used = new Map(accountTokenStats(magpieDir, { now, provider: PROVIDER }).map((a) => [a.accountName.toLowerCase(), a.total]));
  const rows = accounts.map((a) => {
    const scope = authAccountScope(a.auth) || a.slotKey;
    const entry = accountHealth(health, scope);
    const isPaused = paused.has(String(scope)) || paused.has(String(a.slotKey));
    const isCooling = cooling.has(String(scope)) || cooling.has(String(a.lowerName));
    const meta = a.auth?.metadata || {};
    const subId = String(meta.clashSubId || "");
    const slotIndex = Number(meta.clashSlotIndex) || 0;
    const sub = subs.find((s) => s.id === subId);
    const slot = sub?.slots?.find((s) => Number(s.index) === slotIndex || String(s.accountName || "").toLowerCase() === a.lowerName);
    const nodeName = String(slot?.nodeName || meta.clashNodeName || meta.proxyName || "");
    const latency = Number(slot?.latencyMs ?? meta.clashLatencyMs ?? 0);
    const proxy = nodeName
      ? `${sub?.name ? `${sub.name} · ` : ""}${nodeName}${latency > 0 ? ` (${latency}ms)` : ""}`
      : describeAccountProxy(magpieDir, a.auth, PROVIDER);
    let exitIp = String(slot?.exitIp || meta.clashExitIp || "");
    if (!exitIp && a.proxyRef) {
      const saved = proxies.find((p) => p.ref === a.proxyRef || p.id === a.proxyId);
      try {
        if (saved?.url) exitIp = new URL(saved.url).hostname;
      } catch {}
    }
    return {
      name: a.accountName || a.slotKey,
      slotKey: a.slotKey,
      user: a.accountName,
      node: nodeName,
      proxy,
      exitIp,
      today: used.get(a.lowerName) || 0,
      status: isPaused ? "paused" : isCooling ? "cooling" : "available",
      detail: isPaused
        ? (isZh ? "已暂停" : "paused")
        : isCooling
          ? (isZh ? cooldownTextZh(entry, now) : cooldownText(entry, now))
          : (isZh ? "可用" : "available"),
    };
  });
  return {
    total: rows.length,
    cooling: rows.filter((r) => r.status === "cooling").length,
    paused: rows.filter((r) => r.status === "paused").length,
    available: rows.filter((r) => r.status === "available").length,
    accounts: rows,
  };
}

export function pageServicePort(options = {}) {
  return portOf(options?.port ?? DEFAULT_PORT);
}

export function startZenPageService({ magpieDir, input = {}, options = {} }) {
  const port = pageServicePort(options);
  state.magpieDir = magpieDir || state.magpieDir || process.cwd();
  if (input && Object.keys(input).length > 0) state.input = input;
  if (state.started) return state.port;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "OPTIONS") {
      res.writeHead(204, headers());
      return void res.end();
    }
    try {
      if (url.pathname === "/") {
        const body = readFileSync(join(moduleDir, "zen-dashboard.html"), "utf8");
        res.writeHead(200, { ...dashboardHeaders(), "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(body) });
        return void res.end(body);
      }
      if (url.pathname === "/zen-dashboard.js") {
        const body = readFileSync(join(moduleDir, "zen-dashboard.js"), "utf8");
        res.writeHead(200, { ...dashboardHeaders(), "content-type": "text/javascript; charset=utf-8", "content-length": Buffer.byteLength(body) });
        return void res.end(body);
      }
      if (url.pathname === "/api/ping") return json(res, 200, { ok: true });
      if (url.pathname === "/api/subscription-logs" && req.method === "GET") {
        const now = Date.now();
        const entries = await readSubscriptionLogs(state.magpieDir, { now });
        const action = url.searchParams.get("action") || "";
        const status = url.searchParams.get("status") || "";
        const subscriptionId = url.searchParams.get("subscriptionId") || "";
        const query = String(url.searchParams.get("q") || "").trim().toLowerCase().slice(0, 500);
        const filtered = entries.filter((entry) => {
          if (action && entry.action !== action || status && entry.status !== status || subscriptionId && entry.subscriptionId !== subscriptionId) return false;
          if (!query) return true;
          return [entry.subscriptionName, entry.message, ...entry.changes.flatMap((change) => [change.accountName, change.fromNode, change.toNode, change.fromExitIp, change.toExitIp])]
            .some((value) => String(value || "").toLowerCase().includes(query));
        });
        const pageSize = Math.min(100, Math.max(1, Math.trunc(Number(url.searchParams.get("pageSize"))) || 10));
        const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
        const page = Math.min(pages, Math.max(1, Math.trunc(Number(url.searchParams.get("page"))) || 1));
        return json(res, 200, {
          entries: filtered.slice((page - 1) * pageSize, page * pageSize),
          total: filtered.length,
          allTotal: entries.length,
          page, pageSize, pages,
          retentionHours: 24,
          updatedAt: now,
        });
      }
      if (url.pathname === "/api/usage" && req.method === "GET") {
        const dim = ["node", "exit"].includes(url.searchParams.get("dim")) ? url.searchParams.get("dim") : "all";
        const key = String(url.searchParams.get("key") || "");
        refreshTokenPanelData(state.magpieDir, { provider: PROVIDER });
        const history = captureBindings(state.magpieDir);
        const stats = await dashboardUsage(state.magpieDir, { ...Object.fromEntries(url.searchParams), dim, key, history, now: Date.now() });
        return stats ? json(res, 200, stats) : json(res, 400, { error: "Invalid date range" });
      }
      if (url.pathname === "/api/proxies" && req.method === "GET") {
        const lang = url.searchParams.get("lang") === "zh" ? "zh" : "en";
        return json(res, 200, proxyOptions(state.magpieDir, lang));
      }
      if (url.pathname === "/api/accounts" && req.method === "GET") {
        const lang = url.searchParams.get("lang") === "zh" ? "zh" : "en";
        return json(res, 200, accountSummary(state.magpieDir, lang));
      }
      if (url.pathname === "/api/refresh" && req.method === "POST") {
        const user = String(url.searchParams.get("user") || "").trim();
        const known = accountSummary(state.magpieDir, "en").accounts.some((a) => a.user === user);
        if (!user || !known) return json(res, 400, { error: "unknown account" });
        // The app API needs a browser sign-in cookie the service cannot
        // have; magpie's own CLI reads the same card without one.
        const exe = process.env.MAGPIE_EXE || "magpie";
        const { stderr } = await run(exe, ["quota", "refresh", PROVIDER, user, "--json"], {
          timeout: 60_000,
          windowsHide: true,
          maxBuffer: 2 << 20,
        });
        if (stderr && /error:/i.test(stderr)) return json(res, 502, { error: stderr.trim().slice(-500) });
        return json(res, 200, { ok: true });
      }
      if (url.pathname === "/api/doctor" && req.method === "GET") {
        const lang = url.searchParams.get("lang") === "zh" ? "zh" : "en";
        return text(res, 200, formatDoctorReport(buildDoctorReport(state.magpieDir), lang));
      }
      if (url.pathname === "/api/doctor-json" && req.method === "GET") {
        const lang = url.searchParams.get("lang") === "zh" ? "zh" : "en";
        const report = buildDoctorReport(state.magpieDir);
        return json(res, 200, {
          ...report,
          findings: report.findings.map((f) => ({ ...f, text: doctorFindingText(f, lang) })),
        });
      }
      if (url.pathname === "/api/sync" && req.method === "POST") {
        const body = await jsonBody(req);
        const proxyRefs = Array.isArray(body.proxies) ? body.proxies.map(String).filter(Boolean) : [];
        const currentSlot =
          typeof state.input?.magpie?.account === "function" ? state.input.magpie.account(PROVIDER) : "";
        const synced = await syncProxyAccounts({
          magpieDir: state.magpieDir,
          client: state.input?.client,
          isMagpieHost: true,
          currentSlot,
          scope: "all",
          proxyRefs,
          returnPrimary: false,
          pluginProviderId: PROVIDER,
        });
        const result = !synced.ok
          ? { ok: false, error: synced.error }
          : {
              ok: true,
              added: synced.added,
              total: synced.total,
              message:
                synced.added > 0
                  ? `已新增 ${synced.added} 个代理账号，共 ${synced.total} 个代理已绑定。`
                  : `全部 ${synced.total} 个 Magpie 代理账号均已同步绑定。`,
            };
        return json(res, 200, result);
      }
      return json(res, 404, { error: "not found" });
    } catch (error) {
      return json(res, 500, { error: String(error?.message || error) });
    }
  });
  server.on("error", (error) => {
    state.started = false;
    globalThis.__zenFreePageServiceError = String(error?.message || error);
  });
  server.listen(port, "127.0.0.1", () => {
    state.port = server.address()?.port ?? port;
    state.started = true;
  });
  state.server = server;
  state.port = port;
  state.started = true;
  return port;
}
