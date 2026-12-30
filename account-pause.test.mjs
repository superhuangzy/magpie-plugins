import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  clearAccountRequestFailure,
  hasPausedAccounts,
  noteAccountRequestFailure,
  readPausedAccounts,
  retryPausedAccounts,
  summarizePausedAccounts,
  sweepStandaloneAccounts,
} from "./account-pause.mjs";
import { readAccountProxies, readZenFreeAccounts } from "./magpie-proxies.mjs";
import { buildDoctorReport, formatDoctorReport } from "./doctor.mjs";

function makeDir(t, { settings, accounts, accountProxies } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "zen-free-account-pause-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (settings) writeFileSync(join(dir, "settings.json"), JSON.stringify(settings, null, 2));
  writeFileSync(
    join(dir, "providers.json"),
    JSON.stringify(
      {
        providers: [
          {
            id: "zen-free-multi",
            ...(accountProxies ? { accountProxies } : {}),
          },
        ],
      },
      null,
      2,
    ),
  );
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(accounts ?? {}, null, 2));
  return dir;
}

function externalAuth(name, proxyRef) {
  return {
    type: "api",
    key: "public",
    metadata: {
      email: name,
      name,
      source: "external-proxy-import",
      proxyId: `ext:${name.toLowerCase()}`,
      proxyRef,
      proxyName: name,
    },
  };
}

function twoAccountDir(t) {
  const a1 = externalAuth("US-1", "http://127.0.0.1:9001");
  const a2 = externalAuth("US-2", "http://127.0.0.1:9002");
  return {
    dir: makeDir(t, {
      settings: { proxies: [] },
      accounts: {
        "zen-free-multi#us1": a1,
        "zen-free-multi#us2": a2,
      },
      accountProxies: {
        "us-1": "http://127.0.0.1:9001",
        "us-2": "http://127.0.0.1:9002",
      },
    }),
    a1,
    a2,
  };
}

const deadFirst = async (ref) =>
  String(ref).includes(":9001")
    ? { ok: false, latencyMs: 4, error: "timeout" }
    : { ok: true, latencyMs: 8 };

test("two request failures pause a standalone account, remove it from Magpie and unbind its proxy", async (t) => {
  const { dir, a1 } = twoAccountDir(t);
  const first = await noteAccountRequestFailure({
    magpieDir: dir,
    auth: a1,
    reason: "connect timeout after 10000ms",
    probeNode: deadFirst,
    now: 1_000,
  });
  assert.equal(first.paused, false);
  assert.equal(first.count, 1);

  clearAccountRequestFailure(a1);
  const afterClear = await noteAccountRequestFailure({
    magpieDir: dir,
    auth: a1,
    reason: "connect timeout after 10000ms",
    probeNode: deadFirst,
    now: 1_500,
  });
  assert.equal(afterClear.paused, false);
  assert.equal(afterClear.count, 1);

  const paused = await noteAccountRequestFailure({
    magpieDir: dir,
    auth: a1,
    reason: "connect timeout after 10000ms",
    probeNode: deadFirst,
    now: 2_000,
  });
  assert.equal(paused.paused, true);
  assert.equal(paused.entry.slotKey, "zen-free-multi#us1");
  assert.equal(paused.entry.attempts, 1);
  assert.equal(paused.entry.nextRetryAt, 2_000 + 60_000);
  assert.match(paused.entry.lastError, /request failed: connect timeout/);

  assert.equal(hasPausedAccounts(dir), true);
  const state = readPausedAccounts(dir);
  assert.ok(state.accounts["zen-free-multi#us1"]);
  assert.deepEqual(
    readZenFreeAccounts(dir).map((item) => item.slotKey),
    ["zen-free-multi#us2"],
  );
  assert.deepEqual(readAccountProxies(dir).accountProxies, {
    "us-2": "http://127.0.0.1:9002",
  });

  const report = buildDoctorReport(dir, { now: 10_000 });
  assert.equal(report.totals.pausedAccounts, 1);
  assert.ok(report.findings.some((item) => item.code === "accounts-paused"));
  assert.match(formatDoctorReport(report, "zh"), /暂停 US-1/);
});

test("a global outage never pauses an account when the control probe also fails", async (t) => {
  const { dir, a1 } = twoAccountDir(t);
  const allDown = async () => ({ ok: false, latencyMs: 5, error: "fetch failed" });
  const first = await noteAccountRequestFailure({
    magpieDir: dir,
    auth: a1,
    reason: "fetch failed",
    probeNode: allDown,
    now: 1_000,
  });
  assert.equal(first.paused, false);
  const second = await noteAccountRequestFailure({
    magpieDir: dir,
    auth: a1,
    reason: "fetch failed",
    probeNode: allDown,
    now: 1_500,
  });
  assert.equal(second.paused, false);
  assert.equal(second.control, "failed");
  assert.equal(hasPausedAccounts(dir), false);
  assert.equal(readZenFreeAccounts(dir).length, 2);
});

test("paused accounts stay out until due, back off on failure and restore the same account on success", async (t) => {
  const { dir, a1 } = twoAccountDir(t);
  const first = await noteAccountRequestFailure({
    magpieDir: dir,
    auth: a1,
    reason: "timeout",
    probeNode: deadFirst,
    now: 1_000,
  });
  assert.equal(first.paused, false);
  const paused = await noteAccountRequestFailure({
    magpieDir: dir,
    auth: a1,
    reason: "timeout",
    probeNode: deadFirst,
    now: 2_000,
  });
  assert.equal(paused.paused, true);

  const notDue = await retryPausedAccounts({
    magpieDir: dir,
    probeNode: deadFirst,
    now: 10_000,
    dueOnly: true,
  });
  assert.equal(notDue.resumed, 0);
  assert.equal(notDue.retried, 0);

  const stillDead = await retryPausedAccounts({
    magpieDir: dir,
    probeNode: deadFirst,
    now: 62_000,
    dueOnly: true,
  });
  assert.equal(stillDead.resumed, 0);
  assert.equal(stillDead.retried, 1);
  let state = readPausedAccounts(dir).accounts["zen-free-multi#us1"];
  assert.equal(state.attempts, 2);
  assert.equal(state.nextRetryAt, 62_000 + 2 * 60_000);

  const healthy = async () => ({ ok: true, latencyMs: 9 });
  const resumed = await retryPausedAccounts({
    magpieDir: dir,
    probeNode: healthy,
    now: 62_000 + 2 * 60_000,
    dueOnly: true,
  });
  assert.equal(resumed.resumed, 1);
  assert.equal(hasPausedAccounts(dir), false);
  const account = readZenFreeAccounts(dir).find((item) => item.slotKey === "zen-free-multi#us1");
  assert.ok(account);
  assert.equal(account.accountName, "US-1");
  assert.deepEqual(readAccountProxies(dir).accountProxies, {
    "us-1": "http://127.0.0.1:9001",
    "us-2": "http://127.0.0.1:9002",
  });
  assert.deepEqual(
    summarizePausedAccounts(dir, 0).map((item) => item.slotKey),
    [],
  );
});

test("the bare provider slot is protected and never paused", async (t) => {
  const auth = externalAuth("Primary", "http://127.0.0.1:9001");
  const dir = makeDir(t, {
    settings: { proxies: [] },
    accounts: { "zen-free-multi": auth },
    accountProxies: { primary: "http://127.0.0.1:9001" },
  });
  const probe = async () => ({ ok: false, latencyMs: 4, error: "timeout" });
  await noteAccountRequestFailure({ magpieDir: dir, auth, reason: "timeout", probeNode: probe, now: 1_000 });
  const res = await noteAccountRequestFailure({
    magpieDir: dir,
    auth,
    reason: "timeout",
    probeNode: probe,
    now: 2_000,
  });
  assert.equal(res.paused, false);
  assert.equal(res.protected, true);
  assert.ok(existsSync(join(dir, "plugin-auth.json")));
  assert.ok(readZenFreeAccounts(dir).some((item) => item.slotKey === "zen-free-multi"));
});

test("saved Magpie proxy references (@px) are resolved with credentials for probing and restored unchanged", async (t) => {
  const auth = {
    type: "api",
    key: "public",
    metadata: {
      email: "Saved-1",
      name: "Saved-1",
      source: "magpie-proxy-batch",
      proxyId: "px1",
      proxyRef: "@px1",
      proxyName: "Saved-1",
    },
  };
  const dir = makeDir(t, {
    settings: {
      proxies: [{ id: "px1", name: "Saved-1", url: "http://127.0.0.1:9003", user: "u", pass: "p" }],
    },
    accounts: {
      "zen-free-multi#saved1": auth,
      "zen-free-multi#ctrl": externalAuth("Ctrl", "http://127.0.0.1:9004"),
    },
    accountProxies: { "saved-1": "@px1", ctrl: "http://127.0.0.1:9004" },
  });
  const seen = [];
  const probeNode = async (ref) => {
    seen.push(String(ref));
    if (String(ref).includes(":9003")) return { ok: false, latencyMs: 3, error: "timeout" };
    return { ok: true, latencyMs: 7 };
  };
  await noteAccountRequestFailure({ magpieDir: dir, auth, reason: "timeout", probeNode, now: 1_000 });
  const paused = await noteAccountRequestFailure({
    magpieDir: dir,
    auth,
    reason: "timeout",
    probeNode,
    now: 2_000,
  });
  assert.equal(paused.paused, true);
  assert.equal(paused.entry.proxyRef, "@px1");
  assert.ok(seen.some((ref) => ref === "http://u:p@127.0.0.1:9003"));

  const resumed = await retryPausedAccounts({
    magpieDir: dir,
    probeNode: async () => ({ ok: true, latencyMs: 6 }),
    now: 2_000 + 60_000,
  });
  assert.equal(resumed.resumed, 1);
  assert.equal(readAccountProxies(dir).accountProxies["saved-1"], "@px1");
});

test("startup sweep pauses already-dead standalone accounts when another account answers", async (t) => {
  const a1 = externalAuth("Dead-1", "http://127.0.0.1:9011");
  const a2 = externalAuth("Dead-2", "http://127.0.0.1:9012");
  const a3 = externalAuth("Alive", "http://127.0.0.1:9013");
  const dir = makeDir(t, {
    settings: { proxies: [] },
    accounts: {
      "zen-free-multi#d1": a1,
      "zen-free-multi#d2": a2,
      "zen-free-multi#alive": a3,
    },
    accountProxies: {
      "dead-1": "http://127.0.0.1:9011",
      "dead-2": "http://127.0.0.1:9012",
      alive: "http://127.0.0.1:9013",
    },
  });
  const probeNode = async (ref) => {
    const value = String(ref);
    if (value.includes(":9011") || value.includes(":9012")) {
      return { ok: false, latencyMs: 4, error: "timeout" };
    }
    return { ok: true, latencyMs: 8 };
  };
  const swept = await sweepStandaloneAccounts({ magpieDir: dir, probeNode, now: 5_000 });
  assert.equal(swept.paused, 2);
  assert.equal(swept.healthy, 1);
  assert.deepEqual(
    readZenFreeAccounts(dir).map((item) => item.slotKey),
    ["zen-free-multi#alive"],
  );
  const state = readPausedAccounts(dir);
  assert.ok(state.accounts["zen-free-multi#d1"]);
  assert.ok(state.accounts["zen-free-multi#d2"]);
  assert.equal(state.accounts["zen-free-multi#d1"].nextRetryAt, 5_000 + 60_000);

  const allDown = await sweepStandaloneAccounts({
    magpieDir: dir,
    probeNode: async () => ({ ok: false, latencyMs: 4, error: "timeout" }),
    now: 10_000,
  });
  assert.equal(allDown.paused, 0);
  assert.equal(allDown.control, "failed");
  assert.deepEqual(
    readZenFreeAccounts(dir).map((item) => item.slotKey),
    ["zen-free-multi#alive"],
  );
});

test("startup sweep removes duplicate exit-IP accounts and keeps the lowest-latency one", async (t) => {
  const a1 = externalAuth("Slow-1", "http://127.0.0.1:9021");
  const a2 = externalAuth("Fast-1", "http://127.0.0.1:9022");
  const a3 = externalAuth("Other-1", "http://127.0.0.1:9023");
  const dir = makeDir(t, {
    settings: { proxies: [] },
    accounts: {
      "zen-free-multi#slow": a1,
      "zen-free-multi#fast": a2,
      "zen-free-multi#other": a3,
    },
    accountProxies: {
      "slow-1": "http://127.0.0.1:9021",
      "fast-1": "http://127.0.0.1:9022",
      "other-1": "http://127.0.0.1:9023",
    },
  });
  const probeNode = async (ref) => ({
    ok: true,
    latencyMs: String(ref).includes(":9021") ? 120 : String(ref).includes(":9022") ? 20 : 30,
  });
  const exitIpProbe = async (ref) => ({
    ok: true,
    ip: String(ref).includes(":9023") ? "198.51.100.2" : "198.51.100.1",
  });
  const swept = await sweepStandaloneAccounts({
    magpieDir: dir,
    probeNode,
    exitIpProbe,
    now: 5_000,
  });
  assert.equal(swept.deduped, 1);
  assert.equal(swept.paused, 0);
  assert.equal(swept.healthy, 2);
  assert.deepEqual(
    readZenFreeAccounts(dir).map((item) => item.slotKey).sort(),
    ["zen-free-multi#fast", "zen-free-multi#other"],
  );
  assert.equal(hasPausedAccounts(dir), false, "deduped accounts are removed, not paused");
  assert.deepEqual(readAccountProxies(dir).accountProxies, {
    "fast-1": "http://127.0.0.1:9022",
    "other-1": "http://127.0.0.1:9023",
  });
});

test("a paused node that recovers onto an exit IP already in use stays paused", async (t) => {
  const alive = externalAuth("Alive", "http://127.0.0.1:9031");
  const dead = externalAuth("Dead", "http://127.0.0.1:9032");
  const dir = makeDir(t, {
    settings: { proxies: [] },
    accounts: {
      "zen-free-multi#alive": alive,
      "zen-free-multi#dead": dead,
    },
    accountProxies: {
      alive: "http://127.0.0.1:9031",
      dead: "http://127.0.0.1:9032",
    },
  });
  const probeNode = async (ref) =>
    String(ref).includes(":9032")
      ? { ok: false, latencyMs: 3, error: "timeout" }
      : { ok: true, latencyMs: 5 };
  const exitIpProbe = async () => ({ ok: true, ip: "198.51.100.77" });
  const swept = await sweepStandaloneAccounts({
    magpieDir: dir,
    probeNode,
    exitIpProbe,
    now: 1_000,
  });
  assert.equal(swept.paused, 1);
  assert.equal(swept.deduped, 0);

  const retried = await retryPausedAccounts({
    magpieDir: dir,
    probeNode: async () => ({ ok: true, latencyMs: 4 }),
    exitIpProbe,
    now: 1_000 + 60_000,
  });
  assert.equal(retried.resumed, 0);
  assert.equal(retried.retried, 1);
  const state = readPausedAccounts(dir).accounts["zen-free-multi#dead"];
  assert.match(state.lastError, /duplicate exit IP 198\.51\.100\.77/);
  assert.equal(state.attempts, 2);
  assert.equal(readZenFreeAccounts(dir).length, 1);
});
