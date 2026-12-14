// Usage rows are keyed by the Magpie account that served them, but that
// account's proxy can move. This file keeps the binding in force at each time
// so today's tokens can be attributed to the node or egress address that
// actually served them.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { PROVIDER } from "./models.mjs";
import { describeAccountProxy, readZenFreeAccounts } from "./magpie-proxies.mjs";
import { readClashSubscriptions } from "./clash-subscriptions.mjs";

const FILE = "zen-free-binding-history.json";
const KEEP_MS = 31 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 10000;

export function bindingHistoryPath(magpieDir) {
  return join(magpieDir, FILE);
}

export function readBindingHistory(magpieDir) {
  if (!magpieDir) return { version: 1, accounts: {} };
  try {
    const parsed = JSON.parse(readFileSync(bindingHistoryPath(magpieDir), "utf8"));
    if (!parsed || typeof parsed !== "object" || !parsed.accounts || typeof parsed.accounts !== "object") {
      return { version: 1, accounts: {} };
    }
    return parsed;
  } catch {
    return { version: 1, accounts: {} };
  }
}

export function describeBinding(magpieDir, account, subs, now = Date.now()) {
  const meta = account?.auth?.metadata || {};
  const subId = String(meta.clashSubId || "");
  const slotIndex = Number(meta.clashSlotIndex) || 0;
  const sub = subId ? subs.find((s) => s.id === subId) : null;
  const slot = sub?.slots?.find(
    (s) => Number(s.index) === slotIndex || String(s.accountName || "").toLowerCase() === String(account.lowerName || "").toLowerCase(),
  );
  const node = String(slot?.nodeName || meta.clashNodeName || meta.proxyName || "");
  const latency = Number(slot?.latencyMs ?? meta.clashLatencyMs ?? 0);
  return {
    proxy: node
      ? `${sub?.name ? `${sub.name} · ` : ""}${node}${latency > 0 ? ` (${latency}ms)` : ""}`
      : describeAccountProxy(magpieDir, account.auth, PROVIDER),
    node,
    sub: String(sub?.name || ""),
    exitIp: String(slot?.exitIp || meta.clashExitIp || ""),
    accountName: String(account.accountName || ""),
    at: now,
  };
}

export function captureBindings(magpieDir, { now = Date.now() } = {}) {
  if (!magpieDir) return { version: 1, accounts: {} };
  const history = readBindingHistory(magpieDir);
  const subs = readClashSubscriptions(magpieDir);
  const accounts = readZenFreeAccounts(magpieDir, PROVIDER);
  let changed = false;
  for (const account of accounts) {
    const key = String(account.lowerName || account.accountName || "").toLowerCase();
    if (!key) continue;
    const snap = describeBinding(magpieDir, account, subs, now);
    const list = Array.isArray(history.accounts[key]) ? history.accounts[key] : [];
    const open = [...list].reverse().find((e) => !Number(e.to));
    const same = open && open.proxy === snap.proxy && open.node === snap.node && open.exitIp === snap.exitIp;
    if (!same) {
      if (open) open.to = now;
      list.push({ ...snap, from: now, to: 0 });
      changed = true;
    }
    history.accounts[key] = list
      .filter((e) => !Number(e.to) || Number(e.to) > now - KEEP_MS)
      .slice(-MAX_ENTRIES);
  }
  if (changed) {
    const tmp = `${bindingHistoryPath(magpieDir)}.tmp`;
    writeFileSync(tmp, JSON.stringify(history, null, 2));
    renameSync(tmp, bindingHistoryPath(magpieDir));
  }
  return history;
}

export function bindingAt(history, accountName, at) {
  const key = String(accountName || "").toLowerCase();
  const list = history?.accounts?.[key];
  if (!Array.isArray(list) || !list.length) return null;
  const match = list.find((e) => Number(e.from) <= at && (!Number(e.to) || at < Number(e.to)));
  if (match) return match;
  const before = list.filter((e) => Number(e.from) <= at).slice(-1)[0];
  return before || list[0];
}
