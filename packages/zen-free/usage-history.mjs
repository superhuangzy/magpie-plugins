import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { bootstrapProvider, PROVIDER } from "./models.mjs";
import { dayKey, rowTokens } from "./usage-stats.mjs";

let cache;
let loading;

function parseLine(line) {
  if (!line.includes(PROVIDER)) return;
  let row;
  try { row = JSON.parse(line); } catch { return; }
  const user = String(row?.providerAccount ?? "").trim();
  const at = Date.parse(row?.t);
  if (row?.provider !== PROVIDER || !user || !Number.isFinite(at)) return;
  return { user, at, model: String(row.model || "").trim(), total: rowTokens(row).total };
}

async function loadRows(path) {
  const file = await stat(path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!file?.size) {
    cache = undefined;
    return [];
  }
  const previous = cache?.path === path && cache.ino === file.ino ? cache : null;
  if (previous?.size === file.size && previous.mtimeMs === file.mtimeMs) return previous.rows;
  const start = previous && previous.size < file.size ? previous.offset : 0;
  const rows = start ? previous.rows.slice(0, previous.complete) : [];
  let pending = "";
  for await (const chunk of createReadStream(path, { start, end: file.size - 1, encoding: "utf8" })) {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop();
    for (const line of lines) {
      const row = parseLine(line);
      if (row) rows.push(row);
    }
  }
  const complete = rows.length;
  const last = parseLine(pending);
  if (last) rows.push(last);
  cache = { path, ino: file.ino, size: file.size, mtimeMs: file.mtimeMs, offset: file.size - Buffer.byteLength(pending), complete, rows };
  return rows;
}

function timeLabel(date) {
  return `${dayKey(date)} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function rangeBuckets(range, from, to, now, rows) {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  let start = new Date(today);
  let end = new Date(today);
  if (range === "custom") {
    start = new Date(`${from}T00:00:00`);
    end = new Date(`${to}T00:00:00`);
    if (!from || !to || dayKey(start) !== from || dayKey(end) !== to || start > end || end > today || start.getFullYear() < 1) return null;
  } else if (range === "all") {
    for (const row of rows) if (row.at < +start) start.setTime(row.at);
    start.setHours(0, 0, 0, 0);
  } else if (range === "24h") start.setTime(now - 86400000);
  else if (range === "7d" || range === "30d") start.setDate(start.getDate() - parseInt(range, 10) + 1);
  else if (range !== "today") return null;

  const rolling = range === "24h";
  const hourly = rolling || +start === +end;
  const monthly = end - start > 90 * 86400000;
  const stop = rolling ? now : end.setDate(end.getDate() + 1);
  const labels = [];
  const cursor = new Date(start);
  while (+cursor < stop) {
    const date = dayKey(cursor);
    if (hourly) {
      labels.push(timeLabel(cursor));
      cursor.setTime(+cursor + 3600000);
    } else if (monthly) {
      labels.push(date.slice(0, 7));
      cursor.setMonth(cursor.getMonth() + 1, 1);
    } else {
      labels.push(date);
      cursor.setDate(cursor.getDate() + 1);
    }
  }
  const indexes = new Map(labels.map((label, index) => [label, index]));
  function indexOf(at) {
    if (at < +start || at >= stop) return -1;
    if (hourly) return Math.floor((at - start) / 3600000);
    return indexes.get(dayKey(at).slice(0, monthly ? 7 : 10));
  }
  const day = rolling ? `${labels[0]} – ${timeLabel(new Date(now))}`
    : hourly ? dayKey(start) : `${dayKey(start)} – ${dayKey(stop - 1)}`;
  return { labels, indexOf, day };
}

export async function dashboardUsage(dir, { range = "today", from, to, dim = "all", key = "", history, now = Date.now() }) {
  const path = join(dir, "usage.jsonl");
  if (loading?.path !== path) {
    const promise = loadRows(path).finally(() => { if (loading?.promise === promise) loading = undefined; });
    loading = { path, promise };
  }
  const rows = await loading.promise;
  const buckets = rangeBuckets(range, from, to, now, rows);
  if (!buckets) return null;
  const { labels, indexOf, day } = buckets;
  const zeros = () => Array(labels.length).fill(0);
  const hours = zeros();
  const requests = zeros();
  const models = new Map();
  const groups = new Map();
  const allocations = new Map();
  const bindings = new Map();
  let total = 0;
  for (const row of rows) {
    const index = indexOf(row.at);
    if (index < 0) continue;
    const account = row.user.toLowerCase();
    let binding = bindings.get(account);
    if (!binding || binding.from > row.at || (binding.to && binding.to <= row.at)) {
      const snapshots = history?.accounts?.[account];
      binding = Array.isArray(snapshots) && snapshots.length && snapshots[0].from <= row.at && snapshots.findLast((item) => item.from <= row.at && (!item.to || item.to > row.at));
      bindings.set(account, binding);
    }
    const proxy = binding?.node || binding?.proxy || "未知节点";
    const exitIp = binding?.exitIp || "未知出口";
    const group = dim === "exit" ? exitIp : proxy;
    groups.set(group, (groups.get(group) || 0) + row.total);
    if (dim !== "all" && key && key !== group) continue;
    const id = JSON.stringify([account, proxy, exitIp]);
    if (!allocations.has(id)) allocations.set(id, { user: row.user, proxy, exitIp, total: 0 });
    allocations.get(id).total += row.total;
    total += row.total;
    hours[index] += row.total;
    requests[index]++;
    if (!row.total) continue;
    if (!models.has(row.model)) models.set(row.model, zeros());
    models.get(row.model)[index] += row.total;
  }
  return {
    range, day, labels, hours, requests, total, dim, key,
    allocations: [...allocations.values()],
    groups: Array.from(groups, ([key, total]) => ({ key, total })).sort((left, right) => right.total - left.total),
    models: Array.from(models, ([id, hours]) => ({ name: bootstrapProvider.models[id]?.name || id, hours })),
  };
}
