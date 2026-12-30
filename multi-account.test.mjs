import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  allocateAccountName,
  bindAccountProxies,
  describeAccountProxy,
  parseImportedProxies,
  readAccountProxies,
  readExternalProxySource,
  readMagpieProxies,
  sameZenFreeAccount,
  sanitizeProxyUrl,
  validateProxyAddress,
} from "./magpie-proxies.mjs";
import { ZenFreePlugin } from "./index.mjs";
import { sessionID } from "./provider.mjs";

function makeMagpieDir(t, { settings, providers, pluginAuth } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "zen-free-magpie-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (settings !== undefined) {
    writeFileSync(join(dir, "settings.json"), JSON.stringify(settings, null, 2));
  }
  if (providers !== undefined) {
    writeFileSync(join(dir, "providers.json"), JSON.stringify(providers, null, 2));
  }
  if (pluginAuth !== undefined) {
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(pluginAuth, null, 2));
  }
  return dir;
}

function makeFakeHost(magpieDir, initialAuth = {}) {
  const authPath = join(magpieDir, "plugin-auth.json");
  if (!Object.keys(initialAuth).length && !readSafe(authPath)) {
    writeFileSync(authPath, "{}\n");
  } else if (Object.keys(initialAuth).length) {
    writeFileSync(authPath, JSON.stringify(initialAuth, null, 2) + "\n");
  }
  let currentSlot = "";
  const writes = [];
  const client = {
    auth: {
      async set({ path: p, body }) {
        const id = p?.id;
        const slot = id === "zen-free-multi" && currentSlot ? currentSlot : id;
        const all = JSON.parse(readFileSync(authPath, "utf8"));
        all[slot] = body;
        writeFileSync(authPath, JSON.stringify(all, null, 2) + "\n");
        writes.push({ id, slot, body });
        return { data: true };
      },
    },
  };
  const input = {
    directory: magpieDir,
    worktree: magpieDir,
    client,
    magpie: {
      account: (provider) => (provider === "zen-free-multi" ? currentSlot : provider),
      cardActions: true,
    },
  };
  return {
    input,
    writes,
    setCurrentSlot(slot) {
      currentSlot = slot;
    },
    readAuth() {
      return JSON.parse(readFileSync(authPath, "utf8"));
    },
    readProviders() {
      return JSON.parse(readFileSync(join(magpieDir, "providers.json"), "utf8"));
    },
    // Simulates host.js apiKey() + save() + settle()
    async runApiSignIn(hooks, methodIndex, inputs) {
      const allBefore = this.readAuth();
      const slot =
        !("zen-free-multi" in allBefore)
          ? "zen-free-multi"
          : `zen-free-multi#${Math.random().toString(36).slice(2, 8)}`;
      currentSlot = slot;
      const result = await hooks.auth.methods[methodIndex].authorize(inputs);
      if (result.type !== "success") return result;
      const saved = { type: "api", key: result.key, ...(result.metadata ? { metadata: result.metadata } : {}) };
      const all = this.readAuth();
      all[slot] = saved;
      // Simplified settle() using hooks.auth.same
      const others = Object.keys(all).filter(
        (k) => k !== slot && (k === "zen-free-multi" || k.startsWith("zen-free-multi#")),
      );
      for (const k of others) {
        if (hooks.auth.same(saved, all[k]) === true) {
          all[k] = saved;
          delete all[slot];
          break;
        }
      }
      writeFileSync(authPath, JSON.stringify(all, null, 2) + "\n");
      return { type: "success", slot, all };
    },
  };
}

function readSafe(p) {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

test("readMagpieProxies reads saved proxies, groups and SSH proxies without leaking passwords", (t) => {
  const dir = makeMagpieDir(t, {
    settings: {
      proxies: [
        { id: "px1", name: "US-1", url: "http://1.2.3.4:8080", user: "alice", pass: "top-secret" },
        { id: "px2", name: "JP-SSH", url: "ssh://5.6.7.8:22", user: "root", key: "PRIVATE KEY" },
        {
          id: "pxg",
          name: "Auto Group",
          url: "http://1.2.3.4:8080",
          members: ["px1", "px2"],
          mode: "latency",
        },
      ],
      proxyNames: { pxold: "Old Node" },
      proxy: "@px1",
    },
  });
  const { proxies, proxyNames, globalProxy } = readMagpieProxies(dir);
  assert.equal(globalProxy, "@px1");
  assert.deepEqual(proxyNames, { pxold: "Old Node" });
  assert.equal(proxies.length, 3);
  assert.deepEqual(proxies[0], {
    id: "px1",
    ref: "@px1",
    name: "US-1",
    url: "http://1.2.3.4:8080",
    isGroup: false,
    memberCount: 0,
    mode: "",
    isSSH: false,
  });
  assert.equal(proxies[1].isSSH, true);
  assert.equal(proxies[2].isGroup, true);
  assert.equal(proxies[2].memberCount, 2);
  assert.equal(proxies[2].mode, "latency");
  const serialized = JSON.stringify(proxies);
  assert.ok(!serialized.includes("top-secret"));
  assert.ok(!serialized.includes("PRIVATE KEY"));
  assert.equal(sanitizeProxyUrl("http://user:pass@10.0.0.1:7890"), "http://10.0.0.1:7890");
});

test("validateProxyAddress mirrors Magpie proxy address rules", () => {
  assert.equal(validateProxyAddress("http://127.0.0.1:7890"), undefined);
  assert.equal(validateProxyAddress("socks5://10.0.0.2:1080"), undefined);
  assert.equal(validateProxyAddress("127.0.0.1:7890"), undefined);
  assert.ok(validateProxyAddress(""));
  assert.ok(validateProxyAddress("direct"));
  assert.ok(validateProxyAddress("@px1"));
  assert.ok(validateProxyAddress("ftp://10.0.0.1:21"));
});

test("single-account flow lists Magpie proxies dynamically, creates account, and binds providers.json", async (t) => {
  const dir = makeMagpieDir(t, {
    settings: {
      proxies: [
        { id: "pxus", name: "US-1", url: "http://1.1.1.1:8080", user: "u", pass: "pw" },
        { id: "pxjp", name: "JP-1", url: "socks5://2.2.2.2:1080" },
      ],
    },
    providers: {
      providers: [{ id: "openai", name: "OpenAI", key: "sk-keep" }],
      groups: [{ id: "g1", name: "Main" }],
    },
  });
  const host = makeFakeHost(dir);
  const hooks = await ZenFreePlugin(host.input);

  const method = hooks.auth.methods[0];
  const p1 = await method.ask({});
  assert.equal(p1.type, "select");
  assert.equal(p1.key, "proxy");
  assert.deepEqual(
    p1.options.map((o) => o.value),
    ["@pxus", "@pxjp", "direct", "follow", "custom"],
  );
  assert.ok(!JSON.stringify(p1).includes("pw"), "password must never appear in prompt hints");

  const p2 = await method.ask({ proxy: "@pxus" });
  assert.equal(p2.type, "text");
  assert.equal(p2.key, "name");
  assert.equal(p2.placeholder, "US-1");

  assert.equal(await method.ask({ proxy: "@pxus", name: "" }), null);

  const r1 = await host.runApiSignIn(hooks, 0, { proxy: "@pxus", name: "" });
  assert.equal(r1.type, "success");

  // Add second account on the same proxy with blank name -> auto-deduplicates to "US-1 #2"
  const r2 = await host.runApiSignIn(hooks, 0, { proxy: "@pxus", name: "" });
  assert.equal(r2.type, "success");

  // Add a direct account with custom name
  const r3 = await host.runApiSignIn(hooks, 0, { proxy: "direct", name: "My Direct" });
  assert.equal(r3.type, "success");

  // Add a custom proxy account (credentials stay in providers.json, sanitized in plugin-auth.json)
  const pCustom = await method.ask({ proxy: "custom" });
  assert.equal(pCustom.key, "customProxy");
  const r4 = await host.runApiSignIn(hooks, 0, {
    proxy: "custom",
    customProxy: "http://bob:secret99@10.0.0.9:3128",
    name: "",
  });
  assert.equal(r4.type, "success");

  const authAll = host.readAuth();
  assert.equal(Object.keys(authAll).length, 4);
  const names = Object.values(authAll)
    .map((a) => a.metadata.email)
    .sort();
  assert.deepEqual(names, ["10.0.0.9:3128", "My Direct", "US-1", "US-1 #2"]);
  assert.ok(!JSON.stringify(authAll).includes("secret99"), "custom proxy password must not be stored in plugin-auth.json");

  const providersDoc = host.readProviders();
  assert.equal(providersDoc.groups[0].id, "g1", "unrelated providers.json sections preserved");
  assert.equal(providersDoc.providers[0].key, "sk-keep", "other providers preserved");
  const zenEntry = providersDoc.providers.find((p) => p.id === "zen-free-multi");
  assert.deepEqual(zenEntry.accountProxies, {
    "us-1": "@pxus",
    "us-1 #2": "@pxus",
    "my direct": "direct",
    "10.0.0.9:3128": "http://bob:secret99@10.0.0.9:3128",
  });
});

test("batch generation creates one account per Magpie proxy, binds all in providers.json, and is idempotent", async (t) => {
  const dir = makeMagpieDir(t, {
    settings: {
      proxies: [
        { id: "px1", name: "HK-1", url: "http://10.1.0.1:8080" },
        { id: "px2", name: "JP-1", url: "http://10.1.0.2:8080" },
        { id: "px3", name: "SG-1", url: "socks5://10.1.0.3:1080" },
      ],
    },
  });
  const host = makeFakeHost(dir);
  const hooks = await ZenFreePlugin(host.input, { probeImports: false });

  const batch = hooks.auth.methods[1];
  const prompt = await batch.ask({});
  assert.equal(prompt.key, "scope");
  assert.deepEqual(
    prompt.options.map((o) => o.value),
    ["all", "all_with_direct"],
  );

  // First batch run generates all 3 accounts
  const first = await host.runApiSignIn(hooks, 1, { scope: "all" });
  assert.equal(first.type, "success");

  let authAll = host.readAuth();
  assert.equal(Object.keys(authAll).length, 3);
  assert.deepEqual(
    Object.values(authAll)
      .map((a) => a.metadata.email)
      .sort(),
    ["HK-1", "JP-1", "SG-1"],
  );
  assert.deepEqual(readAccountProxies(dir).accountProxies, {
    "hk-1": "@px1",
    "jp-1": "@px2",
    "sg-1": "@px3",
  });

  // Re-running batch when all 3 exist does NOT create duplicates (even after proxy rename!)
  writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify({
      proxies: [
        { id: "px1", name: "HK-Renamed", url: "http://10.1.0.1:8080" },
        { id: "px2", name: "JP-1", url: "http://10.1.0.2:8080" },
        { id: "px3", name: "SG-1", url: "socks5://10.1.0.3:1080" },
        { id: "px4", name: "US-New", url: "http://10.1.0.4:8080" },
      ],
    }),
  );
  const second = await host.runApiSignIn(hooks, 1, { scope: "all_with_direct" });
  assert.equal(second.type, "success");

  authAll = host.readAuth();
  assert.equal(Object.keys(authAll).length, 5);
  assert.deepEqual(
    Object.values(authAll)
      .map((a) => a.metadata.email)
      .sort(),
    ["Direct", "HK-1", "JP-1", "SG-1", "US-New"],
  );
  assert.deepEqual(readAccountProxies(dir).accountProxies, {
    "hk-1": "@px1",
    "jp-1": "@px2",
    "sg-1": "@px3",
    "us-new": "@px4",
    direct: "direct",
  });

  // Re-running once more with no new proxies keeps exact count of 5
  const third = await host.runApiSignIn(hooks, 1, { scope: "all_with_direct" });
  assert.equal(third.type, "success");
  assert.equal(Object.keys(host.readAuth()).length, 5);
});

test("batch generation preserves an existing legacy bare public account without overwriting it", async (t) => {
  const dir = makeMagpieDir(t, {
    settings: {
      proxies: [
        { id: "px1", name: "Node-A", url: "http://10.2.0.1:8080" },
        { id: "px2", name: "Node-B", url: "http://10.2.0.2:8080" },
      ],
    },
  });
  const host = makeFakeHost(dir, {
    "zen-free-multi": { type: "api", key: "public" },
  });
  const hooks = await ZenFreePlugin(host.input, { probeImports: false });
  const res = await host.runApiSignIn(hooks, 1, { scope: "all" });
  assert.equal(res.type, "success");

  const authAll = host.readAuth();
  assert.equal(Object.keys(authAll).length, 3);
  assert.deepEqual(authAll["zen-free-multi"], { type: "api", key: "public" });
  assert.deepEqual(readAccountProxies(dir).accountProxies, {
    "node-a": "@px1",
    "node-b": "@px2",
  });
});

test("batch generation fails gracefully when Magpie has no saved proxies", async (t) => {
  const dir = makeMagpieDir(t, { settings: { proxies: [] } });
  const host = makeFakeHost(dir);
  const hooks = await ZenFreePlugin(host.input);
  assert.equal(await hooks.auth.methods[1].ask({}), null);
  const res = await hooks.auth.methods[1].authorize({});
  assert.equal(res.type, "failed");
  assert.match(res.error, /代理/);
});

test("usage shows live proxy label from providers.json and the page's sync-proxies hook adds new proxies", async (t) => {
  const dir = makeMagpieDir(t, {
    settings: {
      proxies: [
        { id: "px1", name: "Tokyo-1", url: "http://10.3.0.1:8080" },
        { id: "px2", name: "Osaka-2", url: "http://10.3.0.2:8080" },
      ],
    },
  });
  const host = makeFakeHost(dir);
  const hooks = await ZenFreePlugin(host.input, { probeImports: false });

  // Add first account manually
  await host.runApiSignIn(hooks, 0, { proxy: "@px1", name: "Tokyo-1" });
  const auth1 = host.readAuth()["zen-free-multi"];

  const u1 = await hooks.auth.usage(async () => auth1);
  assert.equal(u1.plan, "Tokyo-1");
  assert.deepEqual(u1.windows, []);
  assert.equal(u1.actions, undefined);

  // User changes proxy in Magpie UI (providers.json) -> usage reflects live proxy immediately!
  bindAccountProxies(dir, [{ accountName: "Tokyo-1", proxyRef: "@px2" }]);
  assert.equal(describeAccountProxy(dir, auth1), "Osaka-2");
  const u2 = await hooks.auth.usage(async () => auth1);
  assert.equal(u2.plan, "Osaka-2");

  // Run sync-proxies from the plugin page -> creates missing proxy account (px1 since Tokyo-1 moved to px2!)
  host.setCurrentSlot("zen-free-multi");
  const act = await hooks.auth.action(async () => auth1, {}, { id: "sync-proxies" });
  assert.match(act.message, /Added 1 proxy account/);
  assert.equal(Object.keys(host.readAuth()).length, 2);
  assert.deepEqual(readAccountProxies(dir).accountProxies, {
    "tokyo-1": "@px2",
    "tokyo-1 (px1)": "@px1",
  });
});

test("providers.json collision with custom zen-free-multi endpoint writes to zen-free-multi-plugin", (t) => {
  const dir = makeMagpieDir(t, {
    providers: {
      providers: [{ id: "zen-free-multi", chat: "https://custom.example/v1" }],
    },
  });
  bindAccountProxies(dir, [{ accountName: "US-1", proxyRef: "@px1" }]);
  const info = readAccountProxies(dir);
  assert.equal(info.magpieProviderId, "zen-free-multi-plugin");
  assert.deepEqual(info.accountProxies, { "us-1": "@px1" });
});

test("providers.json refuses to overwrite corrupted JSON", (t) => {
  const dir = makeMagpieDir(t);
  writeFileSync(join(dir, "providers.json"), "{broken json");
  assert.throws(() => bindAccountProxies(dir, [{ accountName: "US-1", proxyRef: "@px1" }]), /cannot be parsed/);
  assert.equal(readFileSync(join(dir, "providers.json"), "utf8"), "{broken json");
});

test("per-account session scoping isolates generated sessions across IP accounts on failover", () => {
  const headers = new Headers({ "x-session-id": "conv-shared-failover" });
  const s1 = sessionID(headers, {}, "px1:us-1");
  const s1Again = sessionID(headers, {}, "px1:us-1");
  const s2 = sessionID(headers, {}, "px2:jp-1");
  const sBare = sessionID(headers, {});
  assert.equal(s1, s1Again);
  assert.notEqual(s1, s2);
  assert.notEqual(s1, sBare);
  assert.notEqual(s2, sBare);
});

test("sameZenFreeAccount and allocateAccountName enforce case-insensitive uniqueness", () => {
  assert.equal(
    sameZenFreeAccount(
      { type: "api", key: "public", metadata: { email: "US-1", source: "manual" } },
      { type: "api", key: "public", metadata: { email: "us-1", source: "manual" } },
    ),
    true,
  );
  assert.equal(
    sameZenFreeAccount(
      { type: "api", key: "public", metadata: { email: "US-1", source: "manual" } },
      { type: "api", key: "public" },
    ),
    false,
  );
  const used = new Set(["us-1"]);
  assert.equal(allocateAccountName("US-1", used), "US-1 #2");
  assert.equal(allocateAccountName("US-1", used, "px9"), "US-1 (px9)");
});

test("parseImportedProxies supports URLs, named formats, CSV, shorthand credentials, and JSON without leaking secrets", () => {
  const text = [
    "# comment line",
    "// another comment",
    "name,url",
    "US-1=http://1.1.1.1:8080",
    "My Proxy = socks5://2.2.2.2:1080",
    "JP-1|http://user:pw@3.3.3.3:8080",
    "SG-1,http://4.4.4.4:8080",
    "5.5.5.5:8080:alice:p=ss",
    "socks5://6.6.6.6:1080:bob:s@cret",
    "http://7.7.7.7:8080#HashNode",
    "http://8.8.8.8:8080 # CommentNode",
    "DE-1 http://9.9.9.9:8080",
    "http://sess1:pwd@sticky.example:10000",
    "http://sess2:pwd@sticky.example:10000",
    "direct",
    "ftp://baduser:badsecret@10.0.0.1:21",
    "ssh://root@10.0.0.2:22",
  ].join("\n");

  const { entries, errors } = parseImportedProxies(text);
  assert.equal(entries.length, 12);
  assert.equal(errors.length, 2);

  assert.equal(entries[0].explicitName, "US-1");
  assert.equal(entries[0].bindingProxyRef, "http://1.1.1.1:8080");

  assert.equal(entries[1].explicitName, "My Proxy");
  assert.equal(entries[1].bindingProxyRef, "socks5://2.2.2.2:1080");

  assert.equal(entries[2].explicitName, "JP-1");
  assert.equal(entries[2].bindingProxyRef, "http://user:pw@3.3.3.3:8080");
  assert.equal(entries[2].storedProxyRef, "http://3.3.3.3:8080");

  assert.equal(entries[3].explicitName, "SG-1");

  // 4-part host:port:user:pass with '=' inside password must NOT be misparsed as name=proxy
  assert.equal(entries[4].explicitName, "");
  assert.equal(entries[4].bindingProxyRef, "http://alice:p%3Dss@5.5.5.5:8080");
  assert.equal(entries[4].storedProxyRef, "http://5.5.5.5:8080");

  // socks5://host:port:user:pass with '@' inside password
  assert.equal(entries[5].bindingProxyRef, "socks5://bob:s%40cret@6.6.6.6:1080");
  assert.equal(entries[5].storedProxyRef, "socks5://6.6.6.6:1080");

  assert.equal(entries[6].explicitName, "HashNode");
  assert.equal(entries[6].bindingProxyRef, "http://7.7.7.7:8080");

  assert.equal(entries[7].explicitName, "CommentNode");
  assert.equal(entries[7].bindingProxyRef, "http://8.8.8.8:8080");

  assert.equal(entries[8].explicitName, "DE-1");

  // Two sticky sessions sharing the same host:port produce distinct proxyIds
  assert.notEqual(entries[9].proxyId, entries[10].proxyId);
  assert.equal(entries[11].bindingProxyRef, "direct");

  // Error preview must redact credentials
  assert.ok(!JSON.stringify(errors).includes("badsecret"), "password must be redacted in errors");
  assert.match(errors[1].error, /ssh:\/\//);

  // Single-line comma, semicolon & whitespace separated strings
  const comma = parseImportedProxies("http://10.0.0.1:8080, http://10.0.0.2:8080");
  assert.equal(comma.entries.length, 2);
  const semi = parseImportedProxies("10.0.0.3:8080; 10.0.0.4:8080");
  assert.equal(semi.entries.length, 2);
  const spaced = parseImportedProxies("http://10.0.0.5:8080 socks5://10.0.0.6:1080 direct");
  assert.equal(spaced.entries.length, 3);

  // JSON array and Magpie { proxies: [...] } format
  const jsonRes = parseImportedProxies(
    JSON.stringify({
      proxies: [
        { name: "JSON-1", url: "http://11.1.1.1:8080", user: "u1", pass: "p1" },
        { name: "JSON-2", host: "11.1.1.2", port: 1080, protocol: "socks5", username: "u2", password: "p2" },
        { name: "Grp", url: "http://11.1.1.1:8080", members: ["a", "b"] },
      ],
    }),
  );
  assert.equal(jsonRes.entries.length, 2);
  assert.equal(jsonRes.errors.length, 1);
  assert.equal(jsonRes.entries[0].bindingProxyRef, "http://u1:p1@11.1.1.1:8080");
  assert.equal(jsonRes.entries[1].bindingProxyRef, "socks5://u2:p2@11.1.1.2:1080");
});

test("auth.import creates accounts from external files/strings without modifying settings.json", async (t) => {
  const initialSettings = {
    proxies: [{ id: "pxkeep", name: "Global-Keep", url: "http://99.99.99.99:8080" }],
  };
  const dir = makeMagpieDir(t, { settings: initialSettings });
  const host = makeFakeHost(dir);
  const hooks = await ZenFreePlugin(host.input, { probeImports: false });

  const results = await hooks.auth.import([
    "Ext-US=http://u1:secret1@10.10.0.1:8080\nftp://invalid.example:21",
    JSON.stringify([
      { name: "Ext-JP", url: "socks5://10.10.0.2:1080", user: "u2", pass: "secret2" },
      "http://sess1:secret3@gate.res.example:9000",
      "http://sess2:secret3@gate.res.example:9000",
    ]),
  ]);

  assert.equal(results.length, 5);
  const successes = results.filter((r) => r.type === "success");
  const failures = results.filter((r) => r.type === "failed");
  assert.equal(successes.length, 4);
  assert.equal(failures.length, 1);
  assert.deepEqual(
    successes.map((r) => r.metadata.email),
    ["Ext-US", "Ext-JP", "gate.res.example:9000", "gate.res.example:9000 #2"],
  );
  // Secrets must NOT appear in plugin-auth metadata
  assert.ok(!JSON.stringify(successes).includes("secret1"));
  assert.ok(!JSON.stringify(successes).includes("secret2"));
  assert.ok(!JSON.stringify(successes).includes("secret3"));

  // Global settings.json must remain completely untouched
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")), initialSettings);

  // Full credentials bound directly in providers.json accountProxies
  assert.deepEqual(readAccountProxies(dir).accountProxies, {
    "ext-us": "http://u1:secret1@10.10.0.1:8080",
    "ext-jp": "socks5://u2:secret2@10.10.0.2:1080",
    "gate.res.example:9000": "http://sess1:secret3@gate.res.example:9000",
    "gate.res.example:9000 #2": "http://sess2:secret3@gate.res.example:9000",
  });

  // Live usage display strips credentials
  assert.equal(describeAccountProxy(dir, { type: "api", key: "public", metadata: successes[0].metadata }), "http://10.10.0.1:8080");
});

test("method 2 imports proxies from external file path or pasted string and is idempotent", async (t) => {
  const dir = makeMagpieDir(t, { settings: { proxies: [] } });
  const proxyFile = join(dir, "my-proxies.txt");
  writeFileSync(
    proxyFile,
    [
      "File-A=http://10.20.0.1:8080",
      "File-B|socks5://alice:topsecret@10.20.0.2:1080",
    ].join("\n"),
  );
  const host = makeFakeHost(dir);
  const hooks = await ZenFreePlugin(host.input, { probeImports: false });

  // Missing file path gives clear error
  const missing = readExternalProxySource(join(dir, "does-not-exist.txt"));
  assert.equal(missing.ok, false);
  assert.match(missing.error, /未找到/);

  // Import from external file via method 2
  const r1 = await host.runApiSignIn(hooks, 2, { source: proxyFile });
  assert.equal(r1.type, "success");
  assert.equal(Object.keys(host.readAuth()).length, 2);
  assert.ok(!JSON.stringify(host.readAuth()).includes("topsecret"));
  assert.deepEqual(readAccountProxies(dir).accountProxies, {
    "file-a": "http://10.20.0.1:8080",
    "file-b": "socks5://alice:topsecret@10.20.0.2:1080",
  });

  // Re-importing same file plus one pasted string adds only the new proxy (no duplicates)
  const r2 = await host.runApiSignIn(hooks, 2, {
    source: "File-A=http://10.20.0.1:8080; Inline-C=http://10.20.0.3:8080",
  });
  assert.equal(r2.type, "success");
  assert.equal(Object.keys(host.readAuth()).length, 3);
  assert.deepEqual(readAccountProxies(dir).accountProxies, {
    "file-a": "http://10.20.0.1:8080",
    "file-b": "socks5://alice:topsecret@10.20.0.2:1080",
    "inline-c": "http://10.20.0.3:8080",
  });

  // Global settings.json proxies remain empty!
  assert.deepEqual(readMagpieProxies(dir).proxies, []);
});

test("multi-account model discovery shares one burst across 20 concurrent accounts and fails over slow/broken probes", async (t) => {
  let modelHits = 0;
  let mode = "fast";
  const server = createServer((req, res) => {
    if (req.url === "/v1/models") {
      modelHits++;
      const hit = modelHits;
      if (mode === "fail-first-two" && hit <= 2) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end('{"error":"proxy down"}');
        return;
      }
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "big-pickle" }, { id: "deepseek-v4.1-flash-free" }] }));
      }, 25);
      return;
    }
    if (req.url === "/catalog") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          opencode: {
            npm: "@ai-sdk/openai-compatible",
            models: {
              "big-pickle": { id: "big-pickle", name: "Big Pickle", cost: { input: 0, output: 0 } },
              "deepseek-v4.1-flash-free": {
                id: "deepseek-v4.1-flash-free",
                name: "DeepSeek V4.1 Flash Free",
                cost: { input: 0, output: 0 },
              },
            },
          },
        }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const origin = `http://127.0.0.1:${server.address().port}`;
  const hooks = await ZenFreePlugin(
    {},
    {
      baseURL: `${origin}/v1`,
      catalogURL: `${origin}/catalog`,
      docsURL: `${origin}/docs`,
      probeStaggerMs: 80,
      discoveryShareMs: 30_000,
    },
  );

  const accounts = Array.from({ length: 20 }, (_, i) => ({
    type: "api",
    key: "public",
    metadata: { email: `proxy-${i + 1}`, proxyId: `px${i + 1}` },
  }));

  // 20 concurrent accounts when first probe is healthy -> only 1 upstream /models call!
  const firstWave = await Promise.all(
    accounts.map((auth) => hooks.provider.models({ models: {} }, { auth })),
  );
  assert.equal(modelHits, 1, "20 concurrent accounts should share 1 healthy probe");
  for (const list of firstWave) {
    assert.equal(list[Symbol.for("magpie.fellBack")], undefined);
    assert.ok(list["big-pickle"]);
    assert.ok(list["deepseek-v4.1-flash-free"]);
  }

  // Subsequent listing within discoveryShareMs reuses shared cache (0 extra requests)
  await Promise.all(accounts.map((auth) => hooks.provider.models({ models: {} }, { auth })));
  assert.equal(modelHits, 1);

  // Explicit refresh where first 2 probes fail 503 -> 3rd probe rescues all 20 accounts cleanly
  mode = "fail-first-two";
  modelHits = 0;
  const refreshed = await Promise.all(
    accounts.map((auth) => hooks.provider.models({ models: {} }, { auth, refresh: true })),
  );
  assert.equal(modelHits, 3, "should fail over to the 3rd probe and stop");
  for (const list of refreshed) {
    assert.equal(list[Symbol.for("magpie.fellBack")], undefined);
    assert.ok(list["big-pickle"]);
  }
});

test("multi-account discovery preserves per-account AsyncLocalStorage proxy context across standby failover and fast-tracks lastHealthyScope", async (t) => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  const via = new AsyncLocalStorage();
  const realFetch = globalThis.fetch;
  const triedAccounts = [];

  globalThis.fetch = async (url, init) => {
    const account = via.getStore();
    if (String(url).endsWith("/models")) {
      triedAccounts.push(account);
      // Only account-10 is healthy; accounts 1..9 fail fast.
      if (account !== "account-10") {
        return new Response("proxy down", { status: 503 });
      }
      return new Response(
        JSON.stringify({ data: [{ id: "big-pickle" }, { id: "deepseek-v4.1-flash-free" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (String(url).endsWith("/catalog")) {
      return new Response(
        JSON.stringify({
          opencode: {
            npm: "@ai-sdk/openai-compatible",
            models: { "big-pickle": { id: "big-pickle", cost: { input: 0, output: 0 } } },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("", { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });

  const hooks = await ZenFreePlugin(
    {},
    {
      baseURL: "http://127.0.0.1:9/v1",
      catalogURL: "http://127.0.0.1:9/catalog",
      docsURL: "http://127.0.0.1:9/docs",
      probeStaggerMs: 5,
      discoveryShareMs: 30_000,
    },
  );

  const accounts = Array.from({ length: 12 }, (_, i) => ({
    type: "api",
    key: "public",
    metadata: { email: `account-${i + 1}`, proxyId: `px${i + 1}` },
  }));

  const wave1 = await Promise.all(
    accounts.map((auth) =>
      via.run(auth.metadata.email, () => hooks.provider.models({ models: {} }, { auth })),
    ),
  );
  assert.ok(triedAccounts.includes("account-10"), "standby failover must invoke account-10 in its own ALS context");
  for (const list of wave1) {
    assert.equal(list[Symbol.for("magpie.fellBack")], undefined);
    assert.ok(list["big-pickle"]);
  }

  // On next explicit refresh, account-10 (lastHealthyScope) should be fast-tracked immediately
  triedAccounts.length = 0;
  const wave2 = await Promise.all(
    accounts.map((auth) =>
      via.run(auth.metadata.email, () => hooks.provider.models({ models: {} }, { auth, refresh: true })),
    ),
  );
  assert.ok(triedAccounts.includes("account-10"));
  assert.ok(triedAccounts.length <= 4, `expected fast-track of lastHealthyScope, got ${triedAccounts.length} tries`);
  for (const list of wave2) {
    assert.equal(list[Symbol.for("magpie.fellBack")], undefined);
    assert.ok(list["big-pickle"]);
  }
});

test("multi-account discovery finishes within burstBudgetMs with fallback when every proxy hangs", async (t) => {
  const realFetch = globalThis.fetch;
  let abortedCount = 0;
  globalThis.fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      const onAbort = () => {
        abortedCount++;
        reject(init.signal.reason ?? new Error("aborted"));
      };
      if (init?.signal?.aborted) {
        onAbort();
        return;
      }
      init?.signal?.addEventListener("abort", onAbort, { once: true });
    });
  t.after(() => {
    globalThis.fetch = realFetch;
  });

  const hooks = await ZenFreePlugin(
    {},
    {
      baseURL: "http://127.0.0.1:9/v1",
      catalogURL: "http://127.0.0.1:9/catalog",
      docsURL: "http://127.0.0.1:9/docs",
      listingTimeoutMs: 5_000,
      auxTimeoutMs: 5_000,
      burstBudgetMs: 120,
      probeStaggerMs: 10,
    },
  );

  const accounts = Array.from({ length: 10 }, (_, i) => ({
    type: "api",
    key: "public",
    metadata: { email: `hang-${i + 1}`, proxyId: `h${i + 1}` },
  }));

  const started = Date.now();
  const results = await Promise.all(
    accounts.map((auth) => hooks.provider.models({ models: {} }, { auth })),
  );
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 1_000, `burst should stop quickly at burstBudgetMs, took ${elapsed}ms`);
  assert.ok(abortedCount >= 1, "lingering hanging fetches must be aborted when burst budget expires");
  for (const list of results) {
    assert.equal(list[Symbol.for("magpie.fellBack")], true);
    assert.ok(Object.keys(list).length > 0, "offline bootstrap models should be returned on fallback");
  }
});

test("external import probes before creating accounts and keeps one account per egress IP", async (t) => {
  const dir = makeMagpieDir(t, { settings: { proxies: [] } });
  const host = makeFakeHost(dir);
  const probeNode = async (ref) => {
    const value = String(ref);
    if (value.includes("10.9.0.3")) return { ok: false, latencyMs: 4, error: "timeout" };
    return { ok: true, latencyMs: value.includes("10.9.0.2") ? 20 : 100 };
  };
  const exitIpProbe = async () => ({ ok: true, ip: "198.51.100.9" });
  const hooks = await ZenFreePlugin(host.input, {
    probeImports: true,
    probeNode,
    exitIpProbe,
    disableClashScheduler: true,
  });

  const results = await hooks.auth.import([
    "A=http://u1:p1@10.9.0.1:8080\nB=http://u2:p2@10.9.0.2:8080\nC=http://10.9.0.3:8080",
  ]);
  const successes = results.filter((r) => r.type === "success");
  const failures = results.filter((r) => r.type === "failed");
  assert.deepEqual(
    successes.map((r) => r.metadata.email),
    ["B"],
    "only the lowest-latency node on the shared exit IP survives",
  );
  assert.equal(failures.length, 2);
  assert.ok(failures.some((r) => /探活失败/.test(r.error)));
  assert.ok(failures.some((r) => /出口 IP 198\.51\.100\.9/.test(r.error)));
  assert.deepEqual(readAccountProxies(dir).accountProxies, {
    b: "http://u2:p2@10.9.0.2:8080",
  });
});

test("batch generation probes newly added saved proxies and skips dead ones", async (t) => {
  const dir = makeMagpieDir(t, {
    settings: {
      proxies: [
        { id: "px1", name: "HK-1", url: "http://10.9.1.1:8080" },
        { id: "px2", name: "JP-Dead", url: "http://10.9.1.2:8080" },
      ],
    },
  });
  const host = makeFakeHost(dir);
  const probeNode = async (ref) => {
    const value = String(ref);
    if (value.includes("10.9.1.2")) return { ok: false, latencyMs: 5, error: "timeout" };
    return { ok: true, latencyMs: 15 };
  };
  const hooks = await ZenFreePlugin(host.input, {
    probeImports: true,
    probeNode,
    exitIpProbe: async () => ({ ok: true, ip: "198.51.100.20" }),
    disableClashScheduler: true,
  });

  const res = await host.runApiSignIn(hooks, 1, { scope: "all" });
  assert.equal(res.type, "success");
  const authAll = host.readAuth();
  assert.deepEqual(
    Object.values(authAll).map((a) => a.metadata.email),
    ["HK-1"],
  );
  assert.deepEqual(readAccountProxies(dir).accountProxies, {
    "hk-1": "@px1",
  });
});

test("an upstream that never sends response headers fails at connectTimeoutMs", async (t) => {
  const server = createServer((_req, res) => {
    const timer = setTimeout(() => {
      try {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"choices":[{"message":{"role":"assistant","content":"late"}}]}');
      } catch {}
    }, 400);
    res.on("close", () => clearTimeout(timer));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const dir = makeMagpieDir(t, { settings: { proxies: [] } });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const hooks = await ZenFreePlugin(
    { directory: dir },
    {
      baseURL: origin,
      magpieConfigDir: dir,
      connectTimeoutMs: 80,
      disableClashScheduler: true,
      probeImports: false,
    },
  );
  const auth = {
    type: "api",
    key: "public",
    metadata: { email: "Slow", name: "Slow", source: "external-proxy-import", proxyId: "ext:slow" },
  };
  const loader = await hooks.auth.loader(async () => auth);
  const started = Date.now();
  await assert.rejects(
    loader.fetch(`${origin}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash-free",
        stream: false,
        messages: [{ role: "user", content: "ping" }],
      }),
    }),
    /Upstream connection timed out after 80ms/,
  );
  assert.ok(Date.now() - started < 350, "connect timeout should fire before the slow response");
});

test("two fetch failures on a standalone account pause it and remove it from Magpie", async (t) => {
  const dead = createServer();
  dead.listen(0, "127.0.0.1");
  await once(dead, "listening");
  const closedPort = dead.address().port;
  dead.close();
  await once(dead, "close");
  const origin = `http://127.0.0.1:${closedPort}`;
  const dir = makeMagpieDir(t, {
    settings: { proxies: [] },
    providers: {
      providers: [
        {
          id: "zen-free-multi",
          accountProxies: {
            "us-1": "http://127.0.0.1:9011",
            "us-2": "http://127.0.0.1:9012",
          },
        },
      ],
    },
    pluginAuth: {
      "zen-free-multi#us1": {
        type: "api",
        key: "public",
        metadata: {
          email: "US-1",
          name: "US-1",
          source: "external-proxy-import",
          proxyId: "ext:us1",
          proxyRef: "http://127.0.0.1:9011",
        },
      },
      "zen-free-multi#us2": {
        type: "api",
        key: "public",
        metadata: {
          email: "US-2",
          name: "US-2",
          source: "external-proxy-import",
          proxyId: "ext:us2",
          proxyRef: "http://127.0.0.1:9012",
        },
      },
    },
  });
  const probeNode = async (ref) =>
    String(ref).includes(":9011")
      ? { ok: false, latencyMs: 3, error: "timeout" }
      : { ok: true, latencyMs: 5 };
  const hooks = await ZenFreePlugin(
    { directory: dir },
    {
      baseURL: origin,
      magpieConfigDir: dir,
      probeNode,
      connectTimeoutMs: 200,
      disableClashScheduler: true,
      probeImports: false,
    },
  );
  const auth = JSON.parse(readFileSync(join(dir, "plugin-auth.json"), "utf8"))["zen-free-multi#us1"];
  const loader = await hooks.auth.loader(async () => auth);
  const call = () =>
    loader.fetch(`${origin}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash-free",
        stream: false,
        messages: [{ role: "user", content: "ping" }],
      }),
    });
  await assert.rejects(call());
  await assert.rejects(call());
  let paused = false;
  for (let i = 0; i < 40; i++) {
    const all = JSON.parse(readFileSync(join(dir, "plugin-auth.json"), "utf8"));
    if (!Object.hasOwn(all, "zen-free-multi#us1")) {
      paused = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(paused, true, "the failing account should be removed after the second failure");
  assert.deepEqual(readAccountProxies(dir).accountProxies, {
    "us-2": "http://127.0.0.1:9012",
  });
  const state = JSON.parse(readFileSync(join(dir, "zen-free-paused-accounts.json"), "utf8"));
  assert.equal(state.accounts["zen-free-multi#us1"].attempts, 1);
});
