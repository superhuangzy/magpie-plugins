// Request-level failure pause for standalone zen-free accounts.
//
// Clash subscription slots already have a pause/retry cycle in
// clash-subscriptions.mjs: a dead node is removed from Magpie and retried on
// a backoff, so Magpie never keeps picking it. Accounts created by external
// import or from Magpie's saved proxy list had no such protection: Magpie's
// own backoff is only a few dozen seconds, so every request paid the dead
// proxy's full dial timeout again (13 dead nodes × ~31s = ~7 minutes).
//
// This module gives those accounts the same lifecycle:
//   * two network failures inside two minutes trigger one confirmation probe
//     and one control-account probe (a global outage never pauses anyone),
//   * a confirmed dead account is saved (auth snapshot included) and removed
//     from Magpie, so it stops taking part in scheduling,
//   * a retry timer probes paused accounts on 1m/2m/5m/10m/20m/30m/60m
//     backoff and restores the exact same account once its proxy answers.

import { join } from "node:path";
import {
  authAccountName,
  authAccountScope,
  bindAccountProxies,
  persistExtraAccounts,
  readJsonFileForRead,
  readZenFreeAccounts,
  removeAccountsFromMagpie,
  resolveMagpieProxyUrl,
  sameZenFreeAccount,
  unbindAccountProxies,
  withFileLock,
  writeJsonDurableWithBackup,
} from "./magpie-proxies.mjs";
import { probeProxyNodes } from "./clash-subscriptions.mjs";

export const PAUSED_ACCOUNTS_FILE = "zen-free-paused-accounts.json";
const DEFAULT_BASE = "https://opencode.ai/inference/v1";
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const PAUSE_BACKOFF_MIN = [1, 2, 5, 10, 20, 30, 60];
const REQUEST_FAILURE_WINDOW_MS = 120_000;
const REQUEST_FAILURE_THRESHOLD = 2;
const MAX_CONTROL_PROBES = 5;

function isObjectRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function pauseBackoffMs(attempts) {
  const step = Math.max(1, Math.floor(Number(attempts) || 1));
  const minutes = PAUSE_BACKOFF_MIN[Math.min(step - 1, PAUSE_BACKOFF_MIN.length - 1)];
  return minutes * 60_000;
}

export function pauseFilePath(magpieDir) {
  return join(magpieDir, PAUSED_ACCOUNTS_FILE);
}

export function readPausedAccounts(magpieDir) {
  if (!magpieDir) return { version: 1, accounts: {} };
  const { data } = readJsonFileForRead(pauseFilePath(magpieDir));
  if (!isObjectRecord(data) || !isObjectRecord(data.accounts)) {
    return { version: 1, accounts: {} };
  }
  return data;
}

export function hasPausedAccounts(magpieDir) {
  return Object.keys(readPausedAccounts(magpieDir).accounts).length > 0;
}

export function summarizePausedAccounts(magpieDir, now = Date.now()) {
  return Object.entries(readPausedAccounts(magpieDir).accounts)
    .map(([slotKey, entry]) => ({
      slotKey,
      accountName: String(entry?.accountName ?? ""),
      scope: String(entry?.scope ?? ""),
      attempts: Number(entry?.attempts) || 1,
      pausedAt: Number(entry?.pausedAt) || 0,
      nextRetryAt: Number(entry?.nextRetryAt) || 0,
      lastProbeAt: Number(entry?.lastProbeAt) || 0,
      lastError: String(entry?.lastError ?? ""),
      due: (Number(entry?.nextRetryAt) || 0) <= now,
    }))
    .sort((a, b) => a.nextRetryAt - b.nextRetryAt);
}

async function updatePausedFile(magpieDir, mutator) {
  const filePath = pauseFilePath(magpieDir);
  return withFileLock(`${filePath}.lock`, async () => {
    const file = readPausedAccounts(magpieDir);
    const result = await mutator(file);
    if (!result?.changed) return result?.value;
    writeJsonDurableWithBackup(filePath, {
      version: 1,
      accounts: result.accounts ?? file.accounts,
    });
    return result.value;
  });
}

function resolveProbeTarget(magpieDir, proxyRef) {
  const raw = String(proxyRef ?? "").trim();
  if (!raw) return null;
  if (raw === "direct") return { kind: "direct" };
  const resolved = resolveMagpieProxyUrl(magpieDir, raw);
  if (!resolved) return null;
  if (resolved === "direct") return { kind: "direct" };
  return { kind: "proxy", url: resolved };
}

async function probeDirectTarget(targetUrl, { timeoutMs, signal, probeDirect } = {}) {
  if (typeof probeDirect === "function") return await probeDirect(targetUrl, { timeoutMs, signal });
  const startedAt = Date.now();
  const timeout = AbortSignal.timeout(timeoutMs || DEFAULT_PROBE_TIMEOUT_MS);
  const reqSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await fetch(targetUrl, {
      headers: {
        Authorization: "Bearer public",
        "X-Opencode-Client": "cli",
        Accept: "application/json",
      },
      signal: reqSignal,
    });
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    if (!Array.isArray(payload?.data)) throw new Error("invalid models payload");
    return { ok: true, latencyMs: Math.max(1, Date.now() - startedAt) };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Math.max(1, Date.now() - startedAt),
      error: error?.message || "probe failed",
    };
  }
}

async function probeTarget(target, targetUrl, { timeoutMs, signal, probeNode, probeDirect } = {}) {
  if (!target) return { ok: false, latencyMs: 0, error: "no probeable proxy" };
  if (target.kind === "direct") {
    return probeDirectTarget(targetUrl, { timeoutMs, signal, probeDirect });
  }
  try {
    const [result] = await probeProxyNodes(
      [{ name: "account", bindingProxyRef: target.url }],
      targetUrl,
      {
        timeoutMs,
        concurrency: 1,
        signal,
        ...(typeof probeNode === "function" ? { probeNode } : {}),
      },
    );
    return {
      ok: Boolean(result?.healthy),
      latencyMs: Number(result?.latencyMs) || 0,
      error: result?.lastError || "",
    };
  } catch (error) {
    return { ok: false, latencyMs: 0, error: error?.message || "probe failed" };
  }
}

const requestFailures = new Map();
const requestPauseInFlight = new Set();
// Exit IP of each active standalone account, learned by the startup sweep:
// a paused node that recovers onto an address already in use stays paused
// instead of becoming a duplicate.
const activeExitIps = new Map();

function failureKey(auth) {
  return authAccountScope(auth) || authAccountName(auth).toLowerCase();
}

export function clearAccountRequestFailure(authOrScope) {
  const key = typeof authOrScope === "string" ? authOrScope : failureKey(authOrScope);
  if (key) requestFailures.delete(key);
}

function findAccountEntry(magpieDir, auth, pluginProviderId) {
  const accounts = readZenFreeAccounts(magpieDir, pluginProviderId);
  const scope = authAccountScope(auth);
  return (
    accounts.find((item) => sameZenFreeAccount(item.auth, auth) === true) ??
    accounts.find((item) => authAccountScope(item.auth) === scope) ??
    accounts.find((item) => item.lowerName === authAccountName(auth).toLowerCase())
  );
}

// Called from the request path when a standalone account's proxy fails at
// the connection level. Two failures inside two minutes confirm the node
// itself died, then the account is paused and removed from Magpie.
export async function noteAccountRequestFailure({
  magpieDir,
  auth,
  reason = "",
  baseURL = DEFAULT_BASE,
  probeNode,
  probeDirect,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  client,
  isMagpieHost = false,
  currentSlot = "",
  pluginProviderId = "zen-free-multi",
  now = Date.now(),
}) {
  if (!magpieDir || !auth) return { paused: false };
  if (typeof auth?.metadata?.clashSubId === "string" && auth.metadata.clashSubId.trim()) {
    return { paused: false };
  }
  const key = failureKey(auth);
  if (!key) return { paused: false };
  if (requestPauseInFlight.has(key)) return { paused: false };
  const previous = requestFailures.get(key);
  const count =
    previous && now - previous.lastAt <= REQUEST_FAILURE_WINDOW_MS ? previous.count + 1 : 1;
  requestFailures.set(key, { count, lastAt: now });
  if (count < REQUEST_FAILURE_THRESHOLD) return { paused: false, count };
  requestFailures.delete(key);

  const match = findAccountEntry(magpieDir, auth, pluginProviderId);
  // The bare provider slot is the plugin's own account; removing it would
  // hide the whole provider from Magpie.
  if (!match || match.slotKey === pluginProviderId) return { paused: false, protected: true };
  const pausedFile = readPausedAccounts(magpieDir);
  if (Object.hasOwn(pausedFile.accounts, match.slotKey)) return { paused: false, already: true };

  const proxyRef = match.liveProxyRef || match.metaProxyRef || auth?.metadata?.proxyRef || "";
  const target = resolveProbeTarget(magpieDir, proxyRef);
  if (!target) return { paused: false, reason: "unprobeable" };
  const targetUrl = `${String(baseURL).replace(/\/+$/, "")}/models`;

  requestPauseInFlight.add(key);
  try {
    const own = await probeTarget(target, targetUrl, {
      timeoutMs,
      probeNode,
      probeDirect,
    });
    if (own.ok) return { paused: false, confirmed: true };

    // Control: another active account. If it also fails, Zen or the local
    // network is down, not this proxy.
    let controlOk = false;
    let controlTried = 0;
    let controlMissing = true;
    const accounts = readZenFreeAccounts(magpieDir, pluginProviderId);
    for (const candidate of accounts) {
      if (candidate.slotKey === match.slotKey) continue;
      const candidateRef =
        candidate.liveProxyRef || candidate.metaProxyRef || candidate.auth?.metadata?.proxyRef || "";
      const candidateTarget = resolveProbeTarget(magpieDir, candidateRef);
      if (!candidateTarget) continue;
      controlMissing = false;
      controlTried++;
      const res = await probeTarget(candidateTarget, targetUrl, {
        timeoutMs,
        probeNode,
        probeDirect,
      });
      if (res.ok) {
        controlOk = true;
        break;
      }
      if (controlTried >= MAX_CONTROL_PROBES) break;
    }
    if (!controlOk) {
      return { paused: false, control: controlMissing ? "missing" : "failed" };
    }

    const entry = {
      slotKey: match.slotKey,
      scope: key,
      accountName: match.accountName || authAccountName(auth),
      auth: match.auth,
      proxyRef,
      attempts: 1,
      pausedAt: now,
      nextRetryAt: now + pauseBackoffMs(1),
      lastProbeAt: now,
      lastError: `request failed: ${reason || own.error || "connection error"}`,
      updatedAt: now,
    };
    await updatePausedFile(magpieDir, (file) => ({
      changed: true,
      accounts: { ...file.accounts, [entry.slotKey]: entry },
      value: entry,
    }));

    try {
      if (entry.accountName) {
        unbindAccountProxies(magpieDir, [entry.accountName], pluginProviderId);
      }
      await removeAccountsFromMagpie({
        magpieDir,
        client,
        isMagpieHost,
        pluginProviderId,
        currentSlot,
        slotKeys: [entry.slotKey],
      });
    } catch (error) {
      await updatePausedFile(magpieDir, (file) => {
        const next = { ...file.accounts };
        delete next[entry.slotKey];
        return { changed: true, accounts: next, value: null };
      }).catch(() => {});
      return { paused: false, error: error?.message || "remove account failed" };
    }
    return { paused: true, entry };
  } finally {
    requestPauseInFlight.delete(key);
  }
}

// Sweep all active standalone accounts once (plugin startup): a node that is
// already dead when the plugin loads would otherwise take two failed requests
// (and the full Magpie dial timeout each) before the request-level pause
// notices it. If every account fails, treat it as a local/Zen outage and
// pause nobody.
export async function sweepStandaloneAccounts({
  magpieDir,
  baseURL = DEFAULT_BASE,
  probeNode,
  probeDirect,
  exitIpProbe,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  concurrency = 8,
  client,
  isMagpieHost = false,
  currentSlot = "",
  pluginProviderId = "zen-free-multi",
  now = Date.now(),
  signal,
}) {
  if (!magpieDir) return { ok: false, error: "未检测到 Magpie 配置目录。", probed: 0, healthy: 0, paused: 0, deduped: 0 };
  const accounts = readZenFreeAccounts(magpieDir, pluginProviderId).filter((item) => {
    if (item.slotKey === pluginProviderId) return false;
    const subId = item.auth?.metadata?.clashSubId;
    return !(typeof subId === "string" && subId.trim());
  });
  const pausedFile = readPausedAccounts(magpieDir);
  const candidates = [];
  let skipped = 0;
  for (const item of accounts) {
    if (Object.hasOwn(pausedFile.accounts, item.slotKey)) continue;
    const proxyRef = item.liveProxyRef || item.metaProxyRef || item.auth?.metadata?.proxyRef || "";
    const target = resolveProbeTarget(magpieDir, proxyRef);
    if (!target) {
      skipped++;
      continue;
    }
    candidates.push({ item, proxyRef, target });
  }
  if (candidates.length === 0) {
    return { ok: true, probed: 0, healthy: 0, paused: 0, deduped: 0, skipped };
  }
  const targetUrl = `${String(baseURL).replace(/\/+$/, "")}/models`;
  const results = new Map();
  const proxyNodes = candidates
    .filter((item) => item.target.kind === "proxy")
    .map((item) => ({ key: item.item.slotKey, bindingProxyRef: item.target.url }));
  if (proxyNodes.length > 0) {
    try {
      const probed = await probeProxyNodes(proxyNodes, targetUrl, {
        timeoutMs,
        concurrency,
        signal,
        ...(typeof probeNode === "function" ? { probeNode } : {}),
        ...(typeof exitIpProbe === "function" ? { exitIpProbe } : {}),
      });
      probed.forEach((res, index) => {
        const key = res?.key ?? proxyNodes[index]?.key;
        if (key) {
          results.set(key, {
            ok: Boolean(res?.healthy),
            error: res?.lastError || "",
            latencyMs: Number(res?.latencyMs) || 0,
            exitIp: typeof res?.exitIp === "string" ? res.exitIp.trim() : "",
          });
        }
      });
    } catch {}
  }
  for (const item of candidates.filter((candidate) => candidate.target.kind === "direct")) {
    const res = await probeTarget(item.target, targetUrl, { timeoutMs, signal, probeDirect });
    results.set(item.item.slotKey, {
      ok: res.ok,
      error: res.error || "",
      latencyMs: Number(res.latencyMs) || 0,
      exitIp: "",
    });
  }
  const evaluated = candidates.filter((item) => results.has(item.item.slotKey));
  if (evaluated.length === 0) {
    return { ok: true, probed: 0, healthy: 0, paused: 0, deduped: 0, skipped };
  }
  const healthy = evaluated.filter((item) => results.get(item.item.slotKey).ok);
  if (healthy.length === 0) {
    return {
      ok: true,
      probed: evaluated.length,
      healthy: 0,
      paused: 0,
      deduped: 0,
      skipped,
      control: "failed",
    };
  }

  // One egress IP, one free allowance: among healthy accounts sharing an
  // exit IP keep the lowest-latency one and remove the duplicates outright
  // (pausing them would only let the retry timer restore them).
  const bestByIp = new Map();
  for (const candidate of healthy) {
    const res = results.get(candidate.item.slotKey);
    if (!res.exitIp) continue;
    const previous = bestByIp.get(res.exitIp);
    if (!previous || res.latencyMs < previous.latencyMs) {
      bestByIp.set(res.exitIp, { candidate, latencyMs: res.latencyMs });
    }
  }
  const duplicates = [];
  for (const candidate of healthy) {
    const res = results.get(candidate.item.slotKey);
    if (!res.exitIp) continue;
    const best = bestByIp.get(res.exitIp);
    if (best && best.candidate !== candidate) duplicates.push(candidate);
  }
  const duplicateSet = new Set(duplicates);
  activeExitIps.clear();
  for (const candidate of healthy) {
    if (duplicateSet.has(candidate)) continue;
    const res = results.get(candidate.item.slotKey);
    if (res.exitIp) {
      activeExitIps.set(candidate.item.slotKey, {
        ip: res.exitIp,
        accountName: candidate.item.accountName,
      });
    }
  }

  const dead = [];
  for (const candidate of evaluated) {
    const res = results.get(candidate.item.slotKey);
    if (res.ok) continue;
    dead.push({
      ...candidate,
      entry: {
        slotKey: candidate.item.slotKey,
        scope: authAccountScope(candidate.item.auth) || candidate.item.lowerName,
        accountName: candidate.item.accountName,
        auth: candidate.item.auth,
        proxyRef: candidate.proxyRef,
        attempts: 1,
        pausedAt: now,
        nextRetryAt: now + pauseBackoffMs(1),
        lastProbeAt: now,
        lastError: `probe failed: ${res.error || "connection failed"}`,
        updatedAt: now,
      },
    });
  }
  const removals = [...dead, ...duplicates];
  if (removals.length === 0) {
    return {
      ok: true,
      probed: evaluated.length,
      healthy: healthy.length,
      paused: 0,
      deduped: 0,
      skipped,
    };
  }
  if (dead.length > 0) {
    await updatePausedFile(magpieDir, (file) => {
      const accountsNext = { ...file.accounts };
      for (const item of dead) accountsNext[item.entry.slotKey] = item.entry;
      return { changed: true, accounts: accountsNext, value: null };
    });
  }
  try {
    const names = removals.map((item) => item.item.accountName).filter(Boolean);
    if (names.length > 0) unbindAccountProxies(magpieDir, names, pluginProviderId);
    await removeAccountsFromMagpie({
      magpieDir,
      client,
      isMagpieHost,
      pluginProviderId,
      currentSlot,
      slotKeys: removals.map((item) => item.item.slotKey),
    });
  } catch (error) {
    if (dead.length > 0) {
      await updatePausedFile(magpieDir, (file) => {
        const accountsNext = { ...file.accounts };
        for (const item of dead) delete accountsNext[item.entry.slotKey];
        return { changed: true, accounts: accountsNext, value: null };
      }).catch(() => {});
    }
    return {
      ok: false,
      error: error?.message || "remove accounts failed",
      probed: evaluated.length,
      healthy: healthy.length,
      paused: 0,
      deduped: 0,
      skipped,
    };
  }
  return {
    ok: true,
    probed: evaluated.length,
    healthy: healthy.length - duplicates.length,
    paused: dead.length,
    deduped: duplicates.length,
    skipped,
  };
}

// Retry paused standalone accounts on their own backoff schedule. A paused
// account keeps its slotKey, name and auth snapshot, so a recovered proxy
// restores the exact same account instead of creating a new one.
export async function retryPausedAccounts({
  magpieDir,
  baseURL = DEFAULT_BASE,
  client,
  isMagpieHost = false,
  currentSlot = "",
  pluginProviderId = "zen-free-multi",
  probeNode,
  probeDirect,
  exitIpProbe,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  dueOnly = true,
  now = Date.now(),
  signal,
}) {
  if (!magpieDir) return { ok: false, error: "未检测到 Magpie 配置目录。", resumed: 0, retried: 0 };
  const file = readPausedAccounts(magpieDir);
  const entries = Object.entries(file.accounts ?? {});
  if (entries.length === 0) return { ok: true, resumed: 0, retried: 0, details: [] };
  const targetUrl = `${String(baseURL).replace(/\/+$/, "")}/models`;
  const outcomes = [];
  let resumed = 0;
  let retried = 0;

  for (const [slotKey, entry] of entries) {
    if (signal?.aborted) break;
    if (dueOnly && (Number(entry?.nextRetryAt) || 0) > now) continue;
    const target = resolveProbeTarget(magpieDir, entry?.proxyRef || entry?.bindingProxyRef || "");
    const probed = await probeTarget(target, targetUrl, {
      timeoutMs,
      signal,
      probeNode,
      probeDirect,
    });
    if (probed.ok) {
      let exitIp = "";
      if (typeof exitIpProbe === "function" && target?.kind === "proxy" && !signal?.aborted) {
        try {
          const ipRes = await exitIpProbe(target.url, { timeoutMs, signal });
          if (ipRes?.ok && typeof ipRes.ip === "string") exitIp = ipRes.ip.trim();
        } catch {}
      }
      const conflict = exitIp
        ? [...activeExitIps.entries()].find(
            ([key, value]) => key !== slotKey && value?.ip === exitIp,
          )
        : undefined;
      if (conflict) {
        const attempts = (Number(entry.attempts) || 1) + 1;
        outcomes.push({
          slotKey,
          status: "retried",
          attempts,
          nextRetryAt: now + pauseBackoffMs(attempts),
          lastError: `duplicate exit IP ${exitIp} (kept ${conflict[1]?.accountName || conflict[0]})`,
          lastProbeAt: now,
          updatedAt: now,
        });
        retried++;
        continue;
      }
      try {
        bindAccountProxies(
          magpieDir,
          [{ accountName: entry.accountName, proxyRef: entry.proxyRef || "" }],
          pluginProviderId,
        );
        await persistExtraAccounts({
          magpieDir,
          client,
          isMagpieHost,
          pluginProviderId,
          currentSlot,
          entries: [{ slotKey, auth: entry.auth }],
        });
        if (exitIp) {
          activeExitIps.set(slotKey, { ip: exitIp, accountName: entry.accountName });
        }
        outcomes.push({ slotKey, status: "resumed" });
        resumed++;
        continue;
      } catch (error) {
        outcomes.push({
          slotKey,
          status: "retried",
          attempts: (Number(entry.attempts) || 1) + 1,
          nextRetryAt: now + pauseBackoffMs((Number(entry.attempts) || 1) + 1),
          lastError: `resume failed: ${error?.message || "unknown error"}`,
          lastProbeAt: now,
          updatedAt: now,
        });
        retried++;
        continue;
      }
    }
    const attempts = (Number(entry.attempts) || 1) + 1;
    outcomes.push({
      slotKey,
      status: "retried",
      attempts,
      nextRetryAt: now + pauseBackoffMs(attempts),
      lastError: probed.error || "probe failed",
      lastProbeAt: now,
      updatedAt: now,
    });
    retried++;
  }

  if (outcomes.length > 0) {
    await updatePausedFile(magpieDir, (current) => {
      const next = { ...current.accounts };
      let changed = false;
      for (const outcome of outcomes) {
        if (!Object.hasOwn(next, outcome.slotKey)) continue;
        changed = true;
        if (outcome.status === "resumed") {
          delete next[outcome.slotKey];
        } else {
          next[outcome.slotKey] = {
            ...next[outcome.slotKey],
            attempts: outcome.attempts,
            nextRetryAt: outcome.nextRetryAt,
            lastError: outcome.lastError,
            lastProbeAt: outcome.lastProbeAt,
            updatedAt: outcome.updatedAt,
          };
        }
      }
      return { changed, accounts: next, value: null };
    });
  }

  return { ok: true, resumed, retried, details: outcomes };
}
