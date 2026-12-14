// Token use, read from the usage log Magpie already keeps.
//
// The plugin does not proxy these requests itself, so the only local record of
// what an account served is Magpie's own usage.jsonl. We read it without
// writing anything back to that log, count each account's tokens for today and
// the channel's tokens per local hour, and hand the figures to the account
// cards and the Usage page's hourly panel. Prompts and responses are never
// part of the log and are never read here.
import { closeSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { bindingAt } from "./binding-history.mjs";
import { bootstrapProvider } from "./models.mjs";

// usage.jsonl is append-only. The rows we need are at the end, so a large file
// only needs its tail; 64 MiB covers a month of ordinary use and keeps a card
// refresh from reading a multi-hundred-megabyte history.
const TAIL_BYTES = 64 * 1024 * 1024;
const CACHE_MS = 15_000;
// The Usage page's panel loads this file as an ordinary script from the
// plugin's folder. It is data, never imported by the plugin host, so writing
// it does not restart the host the way editing a loaded module would.
const moduleDir = typeof import.meta.dir === "string" ? import.meta.dir : dirname(fileURLToPath(import.meta.url));
const PANEL_DATA_FILE = join(moduleDir, "usage-panel-data.js");
const PANEL_WRITE_MS = 10_000;

let cache;
let panelWrittenAt = 0;
let panelWrittenDay = "";

export function clearUsageStatsCache() {
  cache = undefined;
  panelWrittenAt = 0;
  panelWrittenDay = "";
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

export function dayKey(ms) {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return "";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function tokens(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.trunc(n);
}

function zeroTotals() {
  return { in: 0, out: 0, cache: 0, total: 0 };
}

function zeroHours() {
  return new Array(24).fill(0);
}

export function rowTokens(row) {
  const inTok = tokens(row.in);
  const outTok = tokens(row.out);
  const cache = tokens(row.cache_read) + tokens(row.cache_write);
  return { inTok, outTok, cache, total: inTok + outTok + cache };
}

function addRow(totals, row) {
  const n = rowTokens(row);
  if (!n.total) return false;
  totals.in += n.inTok;
  totals.out += n.outTok;
  totals.cache += n.cache;
  totals.total += n.total;
  return true;
}

function addHour(hours, at, row) {
  const n = rowTokens(row);
  if (n.total > 0) hours[new Date(at).getHours()] += n.total;
}

// Every token figure a card or the panel shows is in millions, as the user
// asked: the vendor gives no allowance we could divide by, so there is no
// percentage to read.
export function formatM(value) {
  const n = Math.max(0, Number(value) || 0);
  if (!n) return "0M";
  const m = n / 1_000_000;
  if (m < 0.001) return "<0.001M";
  const digits = m < 1 ? 3 : m < 10 ? 2 : m < 100 ? 1 : 0;
  const shown = m.toFixed(digits);
  return `${digits ? shown.replace(/\.?0+$/, "") : shown}M`;
}

function blankStats(accountName) {
  return { accountName, today: zeroTotals(), hours: zeroHours(), rows: [] };
}

function readTail(path, size) {
  if (size <= TAIL_BYTES) return readFileSync(path, "utf8");
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(TAIL_BYTES);
    const read = readSync(fd, buf, 0, TAIL_BYTES, size - TAIL_BYTES);
    const text = buf.subarray(0, read).toString("utf8");
    // The tail begins in the middle of a line. Drop that line.
    const nl = text.indexOf("\n");
    return nl >= 0 ? text.slice(nl + 1) : "";
  } finally {
    closeSync(fd);
  }
}

function readPeriod(magpieDir, provider, now) {
  const path = join(magpieDir, "usage.jsonl");
  let st;
  try {
    st = statSync(path);
  } catch {
    return null;
  }
  if (
    cache &&
    cache.path === path &&
    cache.provider === provider &&
    now - cache.at >= 0 &&
    now - cache.at < CACHE_MS
  ) {
    return cache.accounts;
  }

  const today = dayKey(now);
  // Only today's rows are needed now; the old 30-day "reference" was an
  // estimate of a limit Zen never publishes and has been removed.
  const accounts = new Map();
  let text;
  try {
    text = readTail(path, st.size);
  } catch {
    return null;
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line || !line.includes(provider)) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row.provider !== provider) continue;
    const accountName = String(row.providerAccount ?? "").trim();
    if (!accountName) continue;
    const at = Date.parse(row.t);
    if (!Number.isFinite(at)) continue;
    const day = dayKey(at);
    // A clock can put a row a little ahead; only this local day counts.
    if (day !== today) continue;

    const key = accountName.toLowerCase();
    let account = accounts.get(key);
    if (!account) {
      account = { accountName, today: zeroTotals(), hours: zeroHours(), rows: [] };
      accounts.set(key, account);
    }
    addRow(account.today, row);
    addHour(account.hours, at, row);
    account.rows.push({ at, total: rowTokens(row).total, model: String(row.model || "").trim() });
  }

  cache = { path, provider, at: now, accounts };
  return accounts;
}

// readAccountTokenUsage returns one account's tokens for today, plus the
// channel's hourly shape, or null when Magpie keeps no usage log here. An
// account that made no calls today is still returned with zeroes, so the card
// can say "0M" rather than silently hiding the row.
export function readAccountTokenUsage(magpieDir, accountName, { now = Date.now(), provider } = {}) {
  const name = String(accountName ?? "").trim();
  if (!magpieDir || !name || !provider) return null;
  const accounts = readPeriod(magpieDir, provider, now);
  if (!accounts) return null;
  return accounts.get(name.toLowerCase()) ?? blankStats(name);
}

// tokenUsageWindows makes the card's one row per account: today's tokens in
// millions, with no amount/limit/used/reset fields. Magpie shows a text row's
// display as-is, so no cap, percentage or bar can be invented. The name is
// `Token`, not the old `Today`: Magpie keeps percentage history under window
// names, and a `Today` name would make it draw the obsolete quota curve again.
// `aside` keeps the row out of routing.
export function tokenUsageWindows(stats) {
  if (!stats) return [];
  return [{
    name: "Token",
    text: "tokens",
    display: `${formatM(stats.today?.total ?? 0)} tokens`,
    aside: true,
  }];
}

// accountTokenStats lists each account Magpie saw today, with its tokens.
// The service joins it with the saved sign-ins so accounts with no calls still
// appear in the dashboard's unfurled detail list.
export function accountTokenStats(magpieDir, { now = Date.now(), provider } = {}) {
  if (!magpieDir || !provider) return [];
  const accounts = readPeriod(magpieDir, provider, now);
  if (!accounts) return [];
  return [...accounts.values()].map((a) => ({ accountName: a.accountName, total: a.today.total }));
}

// channelTokenStats is the whole provider's day: a total and 24 local-hour
// buckets. It is what the Usage page's panel draws, so the chart is a count of
// tokens actually used, not a guess at an allowance.
export function channelTokenStats(magpieDir, { now = Date.now(), provider, dim = "all", key = "", history } = {}) {
  if (!magpieDir || !provider) return null;
  const accounts = readPeriod(magpieDir, provider, now);
  if (!accounts) return null;
  const hours = zeroHours();
  let total = 0;
  for (const account of accounts.values()) {
    total += account.today.total;
    for (let h = 0; h < 24; h++) hours[h] += account.hours[h];
  }
  const out = { day: dayKey(now), total, hours, accounts: accounts.size, dim, key: String(key || "") };

  // Attribute each row to the binding that was live when it was served. A
  // missing snapshot (first run) falls back to the earliest known binding.
  const groups = new Map();
  const models = new Map();
  const requests = zeroHours();
  const focused = (dim === "node" || dim === "exit") && key;
  for (const account of accounts.values()) {
    for (const row of account.rows) {
      const binding = bindingAt(history, account.accountName, row.at);
      const raw = dim === "exit" ? binding?.exitIp : binding?.node || binding?.proxy;
      const groupKey = String(raw || (dim === "exit" ? "未知出口" : "未知节点"));
      const hour = new Date(row.at).getHours();
      if (!focused || groupKey === key) {
        requests[hour]++;
        if (row.total) {
          const model = row.model || "unknown";
          if (!models.has(model)) models.set(model, zeroHours());
          models.get(model)[hour] += row.total;
        }
      }
      if (!row.total) continue;
      let group = groups.get(groupKey);
      if (!group) {
        group = { key: groupKey, total: 0, hours: zeroHours(), accounts: new Set(), proxy: dim === "node" ? binding?.sub || "" : "" };
        groups.set(groupKey, group);
      }
      group.total += row.total;
      group.hours[hour] += row.total;
      group.accounts.add(account.accountName);
    }
  }
  out.groups = [...groups.values()]
    .map((g) => ({ ...g, accounts: g.accounts.size, accountNames: [...g.accounts] }))
    .sort((a, b) => b.total - a.total || a.key.localeCompare(b.key));
  if (focused) {
    const picked = out.groups.find((g) => g.key === key);
    if (picked) {
      out.total = picked.total;
      out.hours = picked.hours;
      out.accounts = picked.accounts;
      out.focus = { key: picked.key, proxy: picked.proxy, accountNames: picked.accountNames };
    }
  }
  if (!focused || out.focus) {
    out.requests = requests;
    out.models = Array.from(models, ([id, hours]) => ({ name: bootstrapProvider.models[id]?.name || id, hours }));
  }
  return out;
}

// refreshTokenPanelData writes the panel's data script. The panel polls this
// file while it is visible, so a new card read (or the next page open) is
// enough to show the latest hourly figures. Nothing is sent over the network.
export function refreshTokenPanelData(magpieDir, { now = Date.now(), provider } = {}) {
  const day = dayKey(now);
  if (panelWrittenDay === day && now - panelWrittenAt < PANEL_WRITE_MS) return false;
  const stats = channelTokenStats(magpieDir, { now, provider });
  const payload = stats ?? { day, total: 0, hours: zeroHours(), accounts: 0 };
  try {
    writeFileSync(
      PANEL_DATA_FILE,
      `window.__zenFreeTokenPanel=${JSON.stringify({ ...payload, at: new Date(now).toISOString() })};\n`,
    );
  } catch {
    return false;
  }
  panelWrittenAt = now;
  panelWrittenDay = day;
  return true;
}
