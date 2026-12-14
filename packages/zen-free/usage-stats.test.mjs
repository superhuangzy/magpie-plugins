import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dashboardUsage } from "./usage-history.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ZenFreePlugin } from "./index.mjs";
import {
  channelTokenStats,
  clearUsageStatsCache,
  formatM,
  readAccountTokenUsage,
  tokenUsageWindows,
} from "./usage-stats.mjs";

const NOW = new Date(2026, 11, 11, 22, 30, 0).getTime();
const ACCOUNT = "[IGG] #03";

function currentDay() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function localStamp(day, hour, minute = 0) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${day}T${pad(hour)}:${pad(minute)}:00`;
}

function line(extra = {}) {
  return JSON.stringify({
    provider: "zen-free-multi",
    providerAccount: ACCOUNT,
    t: localStamp("2026-12-11", 10),
    model: "deepseek-v4.1-flash-free",
    in: 0,
    out: 0,
    cache_read: 0,
    cache_write: 0,
    ...extra,
  });
}

function makeDir(lines) {
  const dir = mkdtempSync(join(tmpdir(), "zen-free-usage-"));
  writeFileSync(join(dir, "usage.jsonl"), `${lines.join("\n")}\n`);
  return dir;
}

test("formats token figures in millions without a cap", () => {
  assert.equal(formatM(0), "0M");
  assert.equal(formatM(455), "<0.001M");
  assert.equal(formatM(3_520_000), "3.52M");
  assert.equal(formatM(132_188_639), "132M");
});

test("reads today's tokens per account and makes one text row", () => {
  clearUsageStatsCache();
  const dir = makeDir([
    line({ in: 100, out: 20, cache_read: 30 }),
    line({ in: 50, out: 10 }),
    line({ model: "mimo-v2.6-flash-free", in: 200, out: 40, cache_write: 5 }),
    line({ t: localStamp("2026-11-20", 12), in: 1000, out: 100 }),
    line({ t: localStamp("2026-12-12", 0), in: 999, out: 999 }),
    line({ provider: "other-provider", in: 999, out: 999 }),
    line({ providerAccount: "", in: 999, out: 999 }),
    line({ in: 0, out: 0, cache_read: 0, cache_write: 0 }),
  ]);
  try {
    const stats = readAccountTokenUsage(dir, "[igg] #03", {
      now: NOW,
      provider: "zen-free-multi",
    });
    assert.ok(stats);
    assert.equal(stats.accountName, ACCOUNT);
    assert.deepEqual(stats.today, { in: 350, out: 70, cache: 35, total: 455 });
    const windows = tokenUsageWindows(stats, { now: NOW });
    assert.equal(windows.length, 1);
    assert.equal(windows[0].name, "Token");
    assert.equal(windows[0].text, "tokens");
    assert.equal(windows[0].display, "<0.001M tokens");
    assert.equal(windows[0].aside, true);
    assert.equal(windows[0].resetsAt, undefined);
    // No vendor allowance is known, so none of these may be sent to Magpie.
    assert.equal(windows[0].amount, undefined);
    assert.equal(windows[0].limit, undefined);
    assert.equal(windows[0].used, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one account is one usage line with no percentage or bar", () => {
  clearUsageStatsCache();
  const dir = makeDir([line({ in: 10_000, out: 72 })]);
  try {
    const stats = readAccountTokenUsage(dir, ACCOUNT, {
      now: NOW,
      provider: "zen-free-multi",
    });
    assert.ok(stats);
    const windows = tokenUsageWindows(stats, { now: NOW });
    assert.equal(windows.length, 1);
    assert.deepEqual(windows[0], {
      name: "Token",
      text: "tokens",
      display: "0.01M tokens",
      aside: true,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a day with no calls still shows 0M instead of a zero-over-zero bar", () => {
  clearUsageStatsCache();
  const dir = makeDir([line({ t: localStamp("2026-11-20", 12), in: 100, out: 20 })]);
  try {
    const stats = readAccountTokenUsage(dir, ACCOUNT, {
      now: NOW,
      provider: "zen-free-multi",
    });
    assert.ok(stats);
    assert.equal(stats.today.total, 0);
    const windows = tokenUsageWindows(stats, { now: NOW });
    assert.equal(windows.length, 1);
    assert.equal(windows[0].display, "0M tokens");
    assert.equal(windows[0].limit, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a provider's hourly totals come from all accounts in the local day", () => {
  clearUsageStatsCache();
  const dir = makeDir([
    line({ t: localStamp("2026-12-11", 10), in: 1_000_000 }),
    line({ t: localStamp("2026-12-11", 14), in: 2_000_000 }),
    line({ t: localStamp("2026-12-11", 14), providerAccount: "[IGG] #04", in: 3_000_000 }),
    line({ t: localStamp("2026-12-11", 23), in: 500_000 }),
    line({ t: localStamp("2026-11-20", 14), in: 999_000_000 }),
    line({ t: localStamp("2026-12-12", 0), in: 999_000_000 }),
    line({ provider: "other-provider", in: 999_000_000 }),
  ]);
  try {
    const stats = channelTokenStats(dir, { now: NOW, provider: "zen-free-multi" });
    assert.ok(stats);
    assert.equal(stats.day, "2026-12-11");
    assert.equal(stats.accounts, 2);
    assert.equal(stats.total, 6_500_000);
    assert.equal(stats.hours.length, 24);
    assert.equal(stats.hours[10], 1_000_000);
    assert.equal(stats.hours[14], 5_000_000);
    assert.equal(stats.hours[23], 500_000);
    assert.equal(stats.hours.reduce((a, b) => a + b, 0), stats.total);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dashboard periods include calendar endpoints and rolling hours, and reload appended records", async () => {
  const dir = makeDir([
    line({ t: "2026-01-01T12:00:00", in: 1 }),
    line({ t: "2026-11-12T00:00:00", in: 2 }),
    line({ t: "2026-12-05T00:00:00", in: 4 }),
    line({ t: "2026-12-10T22:29:59", in: 8 }),
    line({ t: "2026-12-10T22:30:00", in: 16 }),
    line({ in: 32 }),
  ]);
  const query = (range, from, to) => dashboardUsage(dir, { now: NOW, range, from, to });
  try {
    for (const [range, total, count] of [["today", 32, 24], ["24h", 48, 24], ["7d", 60, 7], ["30d", 62, 30], ["all", 63, 12]]) {
      const result = await query(range);
      assert.equal(result.total, total);
      assert.equal(result.labels.length, count);
      assert.equal(result.models[0].hours.reduce((sum, value) => sum + value, 0), total);
    }
    assert.equal((await query("custom", "2026-12-05", "2026-12-10")).total, 28);
    assert.equal(await query("custom", "2026-02-30", "2026-12-10"), null);
    assert.equal(await query("custom", "2026-12-11", "2026-12-09"), null);
    appendFileSync(join(dir, "usage.jsonl"), line({ in: 64 }));
    assert.equal((await query("today")).total, 96);
    appendFileSync(join(dir, "usage.jsonl"), `\n${line({ in: 128 })}\n`);
    assert.equal((await query("today")).total, 224);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("historical filters use the active binding and keep unrecorded nodes unknown", async () => {
  const dir = makeDir([line({ in: 1 }), line({ t: "2026-12-11T12:00:00", in: 2 }), line({ t: "2026-12-11T13:00:00", in: 4 })]);
  const change = Date.parse("2026-12-11T13:00:00");
  const history = { accounts: { [ACCOUNT.toLowerCase()]: [
    { from: change - 3600000, to: change, node: "old", exitIp: "one" },
    { from: change, node: "new", exitIp: "two" },
  ] } };
  try {
    for (const [dim, key, expected] of [["node", "未知节点", 1], ["node", "old", 2], ["exit", "two", 4]]) {
      const result = await dashboardUsage(dir, { history, dim, key, now: NOW });
      assert.equal(result.total, expected);
      assert.equal(result.allocations[0].total, expected);
      assert.equal(result.requests.reduce((sum, count) => sum + count, 0), 1);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no usage log means no token rows, not an error", () => {
  clearUsageStatsCache();
  const dir = mkdtempSync(join(tmpdir(), "zen-free-no-usage-"));
  try {
    assert.equal(
      readAccountTokenUsage(dir, ACCOUNT, { now: NOW, provider: "zen-free-multi" }),
      null,
    );
    assert.deepEqual(tokenUsageWindows(null, { now: NOW }), []);
    assert.equal(channelTokenStats(dir, { now: NOW, provider: "zen-free-multi" }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the 15 second cache can be cleared after new calls arrive", () => {
  clearUsageStatsCache();
  const dir = makeDir([line({ in: 100, out: 20 })]);
  try {
    const first = readAccountTokenUsage(dir, ACCOUNT, {
      now: NOW,
      provider: "zen-free-multi",
    });
    assert.equal(first.today.total, 120);
    writeFileSync(
      join(dir, "usage.jsonl"),
      `${line({ in: 100, out: 20 })}\n${line({ in: 1000, out: 0 })}\n`,
    );
    const cached = readAccountTokenUsage(dir, ACCOUNT, {
      now: NOW + 1000,
      provider: "zen-free-multi",
    });
    assert.equal(cached.today.total, 120);
    clearUsageStatsCache();
    const fresh = readAccountTokenUsage(dir, ACCOUNT, {
      now: NOW + 1000,
      provider: "zen-free-multi",
    });
    assert.equal(fresh.today.total, 1120);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the usage card includes the account's token text row", async () => {
  clearUsageStatsCache();
  const day = currentDay();
  const dir = makeDir([
    line({ t: `${day}T10:00:00`, in: 100, out: 20, cache_read: 30 }),
    line({ t: `${day}T10:00:00`, model: "mimo-v2.6-flash-free", in: 200, out: 40 }),
  ]);
  try {
    const plugin = await ZenFreePlugin(
      { directory: dir, magpie: { cardActions: false } },
      {},
    );
    const usage = await plugin.auth.usage(async () => ({
      type: "api",
      key: "public",
      accountId: ACCOUNT,
      metadata: { name: ACCOUNT },
    }));
    assert.equal(usage.windows.length, 1);
    assert.equal(usage.windows[0].name, "Token");
    assert.equal(usage.windows[0].display, "<0.001M tokens");
    assert.equal(usage.windows[0].amount, undefined);
    assert.equal(usage.windows[0].limit, undefined);
    assert.equal(usage.plan, "OpenCode Zen Free");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
