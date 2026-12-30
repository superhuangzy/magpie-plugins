import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const DIRECT_PROXY = "direct";
export const FOLLOW_PROXY = "follow";
export const CUSTOM_PROXY = "custom";
export const PROXY_REF_PREFIX = "@";

const ALLOWED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:"]);
const AUTH_LOCK_STALE_MS = 10_000;

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function isObjectRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sleepSync(ms) {
  if (ms <= 0) return;
  try {
    // A real blocking sleep; Atomics.wait is allowed on Node/Bun's main
    // thread (unlike browsers), and the busy-wait below is only a fallback.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

// Windows fails an atomic rename (temp over target) with EPERM/EACCES/EBUSY
// when another handle has the destination open without delete-sharing: a
// concurrent reader, or the file momentarily held by a scanner. The same
// error comes back from Magpie's host.js when a plugin writes an account:
// client.auth.set/remove make host.js do its own temp+rename under its lock.
// Both are transient locks, so retry a few times before giving up; the final
// attempt's error is still thrown so the caller can clean up the temp file.
const WRITE_RETRY_DELAYS_MS = [0, 30, 80, 160, 320, 600];
const WRITE_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"]);

function isTransientWriteError(error) {
  if (WRITE_RETRY_CODES.has(error?.code)) return true;
  // A Magpie host may hand the error back as text rather than a Node/Bun
  // error object; the rename's errno strings are stable enough to match.
  const message = typeof error === "string" ? error : error?.message;
  return (
    typeof message === "string" &&
    /EPERM|EACCES|EBUSY|ENOTEMPTY|operation not permitted|being used by another process/i.test(
      message,
    )
  );
}

function renameWithRetry(from, to) {
  let lastError;
  for (const delay of WRITE_RETRY_DELAYS_MS) {
    sleepSync(delay);
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (!isTransientWriteError(error)) throw error;
    }
  }
  throw lastError;
}

// Retry account writes issued to Magpie's host.js. Setting the same auth or
// removing the same account twice is idempotent, so replaying a call whose
// rename raced with a reader is safe; a non-transient error still surfaces.
async function withAuthWriteRetry(fn) {
  let lastError;
  for (const delay of WRITE_RETRY_DELAYS_MS) {
    if (delay) await sleep(delay);
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (!isTransientWriteError(error)) throw error;
    }
  }
  throw lastError;
}

function parseJsonObject(text) {
  if (typeof text !== "string" || !text.trim()) return undefined;
  try {
    const parsed = JSON.parse(stripBom(text));
    return isObjectRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function readJsonFileForRead(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { exists: false, data: undefined, fromBackup: false };
    return { exists: true, data: undefined, fromBackup: false, error };
  }
  const parsed = parseJsonObject(raw);
  if (parsed) return { exists: true, data: parsed, fromBackup: false };
  try {
    const bakRaw = readFileSync(`${filePath}.bak`, "utf8");
    const bakParsed = parseJsonObject(bakRaw);
    if (bakParsed) return { exists: true, data: bakParsed, fromBackup: true };
  } catch {}
  return { exists: true, data: undefined, fromBackup: false, error: new Error(`Invalid JSON in ${filePath}`) };
}

function writeDurableBytes(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    const fd = openSync(tmp, "w", 0o600);
    try {
      for (let off = 0; off < data.length; ) {
        off += writeSync(fd, data, off, data.length - off);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameWithRetry(tmp, filePath);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw error;
  }
}

export function writeJsonDurableWithBackup(filePath, object) {
  if (existsSync(filePath)) {
    const currentRaw = readFileSync(filePath);
    if (!parseJsonObject(currentRaw.toString("utf8"))) {
      throw new Error(`${filePath} cannot be parsed as JSON; refusing to overwrite`);
    }
    const bakPath = `${filePath}.bak`;
    let oldBak = null;
    try {
      oldBak = readFileSync(bakPath);
    } catch {}
    if (!oldBak || !oldBak.equals(currentRaw)) {
      writeDurableBytes(bakPath, currentRaw);
    }
  }
  const nextBytes = Buffer.from(`${JSON.stringify(object, null, 2)}\n`, "utf8");
  writeDurableBytes(filePath, nextBytes);
}

export async function withFileLock(lockPath, fn) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const start = Date.now();
  let tries = 0;
  for (;;) {
    try {
      closeSync(openSync(lockPath, "wx", 0o600));
      break;
    } catch (error) {
      if (!["EEXIST", "EPERM", "EACCES"].includes(error?.code)) throw error;
    }
    let stale = false;
    try {
      stale = Date.now() - statSync(lockPath).mtimeMs > AUTH_LOCK_STALE_MS;
    } catch {}
    if (stale || Date.now() - start > 2 * AUTH_LOCK_STALE_MS) {
      try {
        unlinkSync(lockPath);
      } catch {}
    }
    await sleep(Math.min(50, 5 + 5 * tries++));
  }
  try {
    return await fn();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {}
  }
}

export function resolveMagpieDir(input, options = {}) {
  if (typeof options?.magpieConfigDir === "string" && options.magpieConfigDir.trim()) {
    return options.magpieConfigDir.trim();
  }
  if (input?.magpie && typeof input?.directory === "string" && input.directory.trim()) {
    return input.directory.trim();
  }
  const candidates = [
    process.env.MAGPIE_CONFIG_DIR,
    typeof input?.directory === "string" ? input.directory : "",
    process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, "magpie") : "",
    join(homedir(), ".config", "magpie"),
  ]
    .map((dir) => (typeof dir === "string" ? dir.trim() : ""))
    .filter(Boolean);
  for (const dir of candidates) {
    if (
      existsSync(join(dir, "settings.json")) ||
      existsSync(join(dir, "plugin-auth.json")) ||
      existsSync(join(dir, "providers.json"))
    ) {
      return dir;
    }
  }
  return undefined;
}

export function withProxyScheme(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  return value.includes("://") ? value : `http://${value}`;
}

export function sanitizeProxyUrl(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  if (value === DIRECT_PROXY || value.startsWith(PROXY_REF_PREFIX)) return value;
  try {
    const parsed = new URL(withProxyScheme(value));
    parsed.username = "";
    parsed.password = "";
    const formatted = parsed.href;
    return parsed.pathname === "/" && !parsed.search && !parsed.hash
      ? formatted.replace(/\/$/, "")
      : formatted;
  } catch {
    return value.replace(/\/\/[^/@\s]+@/, "//");
  }
}

export function validateProxyAddress(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return "请输入代理地址，例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080";
  if (value === DIRECT_PROXY || value.startsWith(PROXY_REF_PREFIX)) {
    return "请填写完整的代理地址，例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080";
  }
  try {
    const parsed = new URL(withProxyScheme(value));
    if (!parsed.host || !ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) {
      return "代理地址格式无效，仅支持 http://、https://、socks5://、socks5h://";
    }
    return undefined;
  } catch {
    return "代理地址格式无效，例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080";
  }
}

export function normalizeCustomProxyUrl(raw) {
  const error = validateProxyAddress(raw);
  if (error) throw new Error(error);
  return withProxyScheme(String(raw ?? "").trim());
}

// Resolve a providers.json proxy binding ("@px0004", "direct" or a full URL)
// to a URL the probe client can dial, reading saved proxy credentials from
// settings.json. Proxy groups and SSH proxies cannot be probed directly and
// return "" so callers leave them untouched.
export function resolveMagpieProxyUrl(magpieDir, proxyRef) {
  const raw = String(proxyRef ?? "").trim();
  if (!raw) return "";
  if (raw === DIRECT_PROXY) return DIRECT_PROXY;
  if (!raw.startsWith(PROXY_REF_PREFIX)) return raw;
  if (!magpieDir) return "";
  const { data } = readJsonFileForRead(join(magpieDir, "settings.json"));
  const list = Array.isArray(data?.proxies) ? data.proxies : [];
  const id = raw.slice(PROXY_REF_PREFIX.length);
  const item = list.find((entry) => isObjectRecord(entry) && String(entry.id ?? "").trim() === id);
  if (!item) return "";
  if (Array.isArray(item.members) && item.members.length > 0) return "";
  const rawUrl = typeof item.url === "string" ? item.url.trim() : "";
  if (!rawUrl || /^ssh:\/\//i.test(rawUrl)) return "";
  try {
    const parsed = new URL(withProxyScheme(rawUrl));
    const user = typeof item.user === "string" ? item.user : "";
    const pass = typeof item.pass === "string" ? item.pass : "";
    if (user && !parsed.username) parsed.username = user;
    if (pass && !parsed.password) parsed.password = pass;
    return parsed.pathname === "/" && !parsed.search && !parsed.hash
      ? parsed.href.replace(/\/$/, "")
      : parsed.href;
  } catch {
    return "";
  }
}

export function readMagpieProxies(magpieDir) {
  if (!magpieDir) return { proxies: [], proxyNames: {}, globalProxy: "" };
  const { data } = readJsonFileForRead(join(magpieDir, "settings.json"));
  if (!data) return { proxies: [], proxyNames: {}, globalProxy: "" };
  const rawList = Array.isArray(data.proxies) ? data.proxies : [];
  const seen = new Set();
  const proxies = [];
  for (const item of rawList) {
    if (!isObjectRecord(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    const members = Array.isArray(item.members)
      ? item.members.filter((member) => typeof member === "string" && member.trim())
      : [];
    const isGroup = members.length > 0;
    const rawUrl = typeof item.url === "string" ? item.url.trim() : "";
    proxies.push({
      id,
      ref: `${PROXY_REF_PREFIX}${id}`,
      name,
      url: sanitizeProxyUrl(rawUrl),
      isGroup,
      memberCount: members.length,
      mode: typeof item.mode === "string" ? item.mode.trim() : "",
      isSSH: !isGroup && /^ssh:\/\//i.test(rawUrl),
    });
  }
  const proxyNames = {};
  if (isObjectRecord(data.proxyNames)) {
    for (const [id, name] of Object.entries(data.proxyNames)) {
      if (typeof name === "string" && name.trim()) proxyNames[id] = name.trim();
    }
  }
  const globalProxy = typeof data.proxy === "string" ? data.proxy.trim() : "";
  return { proxies, proxyNames, globalProxy };
}

function hasCustomEndpoint(providerEntry) {
  if (!isObjectRecord(providerEntry)) return false;
  return Boolean(
    providerEntry.chat ||
      providerEntry.responses ||
      providerEntry.anthropic ||
      providerEntry.gemini ||
      providerEntry.baseAPI,
  );
}

export function resolveMagpieProviderId(providersData, pluginProviderId = "zen-free-multi") {
  const list = Array.isArray(providersData?.providers) ? providersData.providers : [];
  const collision = list.find(
    (item) => item?.id === pluginProviderId && hasCustomEndpoint(item),
  );
  return collision ? `${pluginProviderId}-plugin` : pluginProviderId;
}

export function readAccountProxies(magpieDir, pluginProviderId = "zen-free-multi") {
  if (!magpieDir) return { magpieProviderId: pluginProviderId, providerProxy: "", accountProxies: {} };
  const { data } = readJsonFileForRead(join(magpieDir, "providers.json"));
  const magpieProviderId = resolveMagpieProviderId(data, pluginProviderId);
  const list = Array.isArray(data?.providers) ? data.providers : [];
  const entry = list.find((item) => item?.id === magpieProviderId);
  const accountProxies = {};
  if (isObjectRecord(entry?.accountProxies)) {
    for (const [user, value] of Object.entries(entry.accountProxies)) {
      const key = String(user).trim().toLowerCase();
      const proxy = typeof value === "string" ? value.trim() : "";
      if (key && proxy) accountProxies[key] = proxy;
    }
  }
  const providerProxy = typeof entry?.proxy === "string" ? entry.proxy.trim() : "";
  return { magpieProviderId, providerProxy, accountProxies };
}

export function bindAccountProxies(magpieDir, bindings, pluginProviderId = "zen-free-multi") {
  if (!magpieDir || !Array.isArray(bindings) || bindings.length === 0) return false;
  const providersPath = join(magpieDir, "providers.json");
  let doc;
  if (existsSync(providersPath)) {
    const parsed = parseJsonObject(readFileSync(providersPath, "utf8"));
    if (!parsed) {
      throw new Error(`${providersPath} cannot be parsed as JSON; refusing to overwrite`);
    }
    doc = parsed;
  } else {
    doc = { providers: [] };
  }
  if (!Array.isArray(doc.providers)) doc.providers = [];
  const magpieProviderId = resolveMagpieProviderId(doc, pluginProviderId);
  let entry = doc.providers.find((item) => item?.id === magpieProviderId);
  if (!entry) {
    entry = { id: magpieProviderId };
    doc.providers.push(entry);
  }
  const nextProxies = {};
  if (isObjectRecord(entry.accountProxies)) {
    for (const [user, value] of Object.entries(entry.accountProxies)) {
      const key = String(user).trim().toLowerCase();
      const proxy = typeof value === "string" ? value.trim() : "";
      if (key && proxy) nextProxies[key] = proxy;
    }
  }
  for (const binding of bindings) {
    const key = String(binding?.accountName ?? "").trim().toLowerCase();
    if (!key) continue;
    const raw = typeof binding?.proxyRef === "string" ? binding.proxyRef.trim() : "";
    if (!raw || raw === FOLLOW_PROXY) {
      delete nextProxies[key];
    } else {
      nextProxies[key] = raw;
    }
  }
  if (Object.keys(nextProxies).length > 0) {
    entry.accountProxies = nextProxies;
  } else {
    delete entry.accountProxies;
  }
  writeJsonDurableWithBackup(providersPath, doc);
  return true;
}

export function unbindAccountProxies(magpieDir, accountNames, pluginProviderId = "zen-free-multi") {
  if (!magpieDir || !Array.isArray(accountNames) || accountNames.length === 0) return false;
  const providersPath = join(magpieDir, "providers.json");
  if (!existsSync(providersPath)) return false;
  const parsed = parseJsonObject(readFileSync(providersPath, "utf8"));
  if (!parsed) {
    throw new Error(`${providersPath} cannot be parsed as JSON; refusing to overwrite`);
  }
  if (!Array.isArray(parsed.providers)) return false;
  const magpieProviderId = resolveMagpieProviderId(parsed, pluginProviderId);
  const entry = parsed.providers.find((item) => item?.id === magpieProviderId);
  if (!entry || !isObjectRecord(entry.accountProxies)) return false;

  const removeSet = new Set(
    accountNames.map((name) => String(name ?? "").trim().toLowerCase()).filter(Boolean),
  );
  if (removeSet.size === 0) return false;

  let changed = false;
  const nextProxies = {};
  for (const [user, value] of Object.entries(entry.accountProxies)) {
    const key = String(user).trim().toLowerCase();
    const proxy = typeof value === "string" ? value.trim() : "";
    if (!key || !proxy) continue;
    if (removeSet.has(key)) {
      changed = true;
      continue;
    }
    nextProxies[key] = proxy;
  }
  if (!changed) return false;

  if (Object.keys(nextProxies).length > 0) {
    entry.accountProxies = nextProxies;
  } else {
    delete entry.accountProxies;
  }
  writeJsonDurableWithBackup(providersPath, parsed);
  return true;
}

export function authAccountName(auth) {
  if (!isObjectRecord(auth)) return "";
  for (const candidate of [auth.accountId, auth.metadata?.email, auth.metadata?.name, auth.email]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return "";
}

export function authAccountScope(auth) {
  if (!isObjectRecord(auth)) return "";
  const proxyId = typeof auth.metadata?.proxyId === "string" ? auth.metadata.proxyId.trim() : "";
  const name = authAccountName(auth).toLowerCase();
  if (proxyId && name) return `${proxyId}:${name}`;
  return proxyId || name;
}

export function sanitizeAccountLabel(raw) {
  return String(raw ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

export function readZenFreeAccounts(magpieDir, pluginProviderId = "zen-free-multi") {
  if (!magpieDir) return [];
  const { data } = readJsonFileForRead(join(magpieDir, "plugin-auth.json"));
  if (!data) return [];
  const { accountProxies } = readAccountProxies(magpieDir, pluginProviderId);
  const keys = Object.keys(data)
    .filter((key) => key === pluginProviderId || key.startsWith(`${pluginProviderId}#`))
    .sort((a, b) => (a === pluginProviderId ? -1 : b === pluginProviderId ? 1 : a.localeCompare(b)));
  return keys.map((slotKey) => {
    const auth = isObjectRecord(data[slotKey]) ? data[slotKey] : {};
    const accountName = authAccountName(auth);
    const lowerName = accountName.toLowerCase();
    const proxyId = typeof auth.metadata?.proxyId === "string" ? auth.metadata.proxyId.trim() : "";
    const metaProxyRef =
      typeof auth.metadata?.proxyRef === "string" ? auth.metadata.proxyRef.trim() : "";
    const liveProxyRef = lowerName ? accountProxies[lowerName] ?? "" : "";
    return {
      slotKey,
      auth,
      accountName,
      lowerName,
      proxyId,
      proxyRef: liveProxyRef || metaProxyRef,
      liveProxyRef,
      metaProxyRef,
    };
  });
}

export function allocateAccountName(preferred, usedLowerNames, suffixHint = "") {
  const base = sanitizeAccountLabel(preferred) || "Zen Account";
  if (!usedLowerNames.has(base.toLowerCase())) {
    usedLowerNames.add(base.toLowerCase());
    return base;
  }
  const cleanHint = sanitizeAccountLabel(suffixHint);
  if (cleanHint) {
    const hinted = sanitizeAccountLabel(`${base} (${cleanHint})`);
    if (hinted && !usedLowerNames.has(hinted.toLowerCase())) {
      usedLowerNames.add(hinted.toLowerCase());
      return hinted;
    }
  }
  for (let i = 2; ; i++) {
    const candidate = `${base} #${i}`;
    if (!usedLowerNames.has(candidate.toLowerCase())) {
      usedLowerNames.add(candidate.toLowerCase());
      return candidate;
    }
  }
}

export function allocateSlotKey(pluginProviderId, usedSlots, reservedSlot = "", hint = "") {
  const normalizedHint = String(hint ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 12);
  if (normalizedHint) {
    const direct = `${pluginProviderId}#${normalizedHint}`;
    if (!usedSlots.has(direct) && direct !== reservedSlot) {
      usedSlots.add(direct);
      return direct;
    }
  }
  for (;;) {
    const suffix = randomBytes(4).toString("hex").slice(0, 6);
    const candidate = `${pluginProviderId}#${suffix}`;
    if (!usedSlots.has(candidate) && candidate !== reservedSlot) {
      usedSlots.add(candidate);
      return candidate;
    }
  }
}

export function buildAccountAuth({
  accountName,
  proxyId = "",
  proxyRef = "",
  proxyName = "",
  source = "manual",
  extraMetadata = undefined,
}) {
  const metadata = {
    ...(isObjectRecord(extraMetadata) ? extraMetadata : {}),
    email: accountName,
    name: accountName,
    source,
  };
  if (proxyId) metadata.proxyId = proxyId;
  if (proxyRef) metadata.proxyRef = proxyRef;
  if (proxyName) metadata.proxyName = proxyName;
  return {
    type: "api",
    key: "public",
    metadata,
  };
}

export function sameZenFreeAccount(now, was) {
  if (!isObjectRecord(now) || !isObjectRecord(was)) return undefined;
  const nowSubId = typeof now.metadata?.clashSubId === "string" ? now.metadata.clashSubId.trim() : "";
  const wasSubId = typeof was.metadata?.clashSubId === "string" ? was.metadata.clashSubId.trim() : "";
  if (nowSubId && wasSubId) {
    const nowSlot = Number(now.metadata?.clashSlotIndex);
    const wasSlot = Number(was.metadata?.clashSlotIndex);
    if (nowSubId === wasSubId && Number.isInteger(nowSlot) && nowSlot > 0 && nowSlot === wasSlot) {
      return true;
    }
    if (nowSubId !== wasSubId || nowSlot !== wasSlot) {
      return false;
    }
  }
  const nowProxyId = typeof now.metadata?.proxyId === "string" ? now.metadata.proxyId.trim() : "";
  const wasProxyId = typeof was.metadata?.proxyId === "string" ? was.metadata.proxyId.trim() : "";
  if (
    (now.metadata?.source === "magpie-proxy-batch" ||
      now.metadata?.source === "external-proxy-import") &&
    nowProxyId &&
    wasProxyId &&
    nowProxyId === wasProxyId
  ) {
    return true;
  }
  const nowName = authAccountName(now).toLowerCase();
  const wasName = authAccountName(was).toLowerCase();
  if (nowName && wasName) return nowName === wasName;
  if (nowName || wasName) return false;
  return undefined;
}

export function describeAccountProxy(magpieDir, auth, pluginProviderId = "zen-free-multi") {
  const accountName = authAccountName(auth);
  const lowerName = accountName.toLowerCase();
  const { accountProxies, providerProxy } = readAccountProxies(magpieDir, pluginProviderId);
  const { proxies, proxyNames } = readMagpieProxies(magpieDir);
  const choice =
    (lowerName && accountProxies[lowerName]) ||
    (typeof auth?.metadata?.proxyRef === "string" ? auth.metadata.proxyRef.trim() : "") ||
    providerProxy;
  if (!choice || choice === FOLLOW_PROXY) return "";
  if (choice === DIRECT_PROXY) return "直连";
  if (choice.startsWith(PROXY_REF_PREFIX)) {
    const id = choice.slice(PROXY_REF_PREFIX.length);
    const saved = proxies.find((item) => item.id === id);
    if (saved) return saved.name;
    if (proxyNames[id]) return `${proxyNames[id]} (已移除)`;
    if (typeof auth?.metadata?.proxyName === "string" && auth.metadata.proxyName.trim()) {
      return `${auth.metadata.proxyName.trim()} (已移除)`;
    }
    return choice;
  }
  return sanitizeProxyUrl(choice);
}

export function selectBatchTargets(proxies, scope = "all") {
  const nodes = proxies.filter((item) => !item.isGroup);
  const includeDirect =
    scope === "with_direct" || scope === "all_with_direct" || scope === "nodes_with_direct";
  const includeGroups = scope === "all" || scope === "all_with_direct" || nodes.length === 0;
  const chosen = includeGroups ? proxies : nodes;
  const targets = chosen.map((proxy) => ({
    kind: "saved",
    proxyId: proxy.id,
    proxyRef: proxy.ref,
    proxyName: proxy.name,
    url: proxy.url,
  }));
  if (includeDirect) {
    targets.push({
      kind: "direct",
      proxyId: DIRECT_PROXY,
      proxyRef: DIRECT_PROXY,
      proxyName: "Direct",
      url: "",
    });
  }
  return targets;
}

async function writeExtraAccountsDirect(magpieDir, entries) {
  if (!magpieDir || entries.length === 0) return;
  const authPath = join(magpieDir, "plugin-auth.json");
  await withFileLock(`${authPath}.lock`, async () => {
    let all = {};
    if (existsSync(authPath)) {
      const parsed = parseJsonObject(readFileSync(authPath, "utf8"));
      if (!parsed) {
        throw new Error(`${authPath} cannot be parsed as JSON; refusing to overwrite`);
      }
      all = parsed;
    }
    let changed = false;
    for (const { slotKey, auth } of entries) {
      if (JSON.stringify(all[slotKey]) !== JSON.stringify(auth)) {
        all[slotKey] = auth;
        changed = true;
      }
    }
    if (changed) writeJsonDurableWithBackup(authPath, all);
  });
}

export async function persistExtraAccounts({ magpieDir, client, isMagpieHost, pluginProviderId, currentSlot, entries }) {
  if (entries.length === 0) return;
  const viaClient = [];
  const viaDisk = [];
  for (const entry of entries) {
    // In Magpie's host.js, client.auth.set({ path: { id: slotKey } }) remaps
    // id === pluginProviderId to scope.key (currentSlot), whereas any
    // `${pluginProviderId}#...` slotKey writes directly under host.js's lock
    // and emits the live `auth` event to Magpie.
    const canUseClient =
      isMagpieHost &&
      typeof client?.auth?.set === "function" &&
      (entry.slotKey !== pluginProviderId || entry.slotKey === currentSlot);
    if (canUseClient) viaClient.push(entry);
    else viaDisk.push(entry);
  }
  for (const { slotKey, auth } of viaClient) {
    await withAuthWriteRetry(() => client.auth.set({ path: { id: slotKey }, body: auth }));
  }
  if (viaDisk.length > 0) {
    await writeExtraAccountsDirect(magpieDir, viaDisk);
  }
}

async function removeAccountsDirect(magpieDir, slotKeys) {
  if (!magpieDir || slotKeys.length === 0) return;
  const authPath = join(magpieDir, "plugin-auth.json");
  if (!existsSync(authPath)) return;
  await withFileLock(`${authPath}.lock`, async () => {
    if (!existsSync(authPath)) return;
    const parsed = parseJsonObject(readFileSync(authPath, "utf8"));
    if (!parsed) {
      throw new Error(`${authPath} cannot be parsed as JSON; refusing to overwrite`);
    }
    let changed = false;
    for (const slotKey of slotKeys) {
      if (Object.prototype.hasOwnProperty.call(parsed, slotKey)) {
        delete parsed[slotKey];
        changed = true;
      }
    }
    if (changed) writeJsonDurableWithBackup(authPath, parsed);
  });
}

export async function removeAccountsFromMagpie({
  magpieDir,
  client,
  isMagpieHost = false,
  pluginProviderId = "zen-free-multi",
  currentSlot = "",
  slotKeys = [],
}) {
  const uniqueKeys = [...new Set((slotKeys ?? []).map((k) => String(k ?? "").trim()).filter(Boolean))];
  if (uniqueKeys.length === 0) return 0;
  const viaClient = [];
  const viaDisk = [];
  for (const slotKey of uniqueKeys) {
    const canUseClient =
      isMagpieHost &&
      typeof client?.auth?.remove === "function" &&
      (slotKey !== pluginProviderId || slotKey === currentSlot);
    if (canUseClient) viaClient.push(slotKey);
    else viaDisk.push(slotKey);
  }
  for (const slotKey of viaClient) {
    await withAuthWriteRetry(() => client.auth.remove({ path: { id: slotKey } }));
  }
  if (viaDisk.length > 0) {
    await removeAccountsDirect(magpieDir, viaDisk);
  }
  return uniqueKeys.length;
}

// Probe newly imported accounts before they are created: dead proxies are
// skipped instead of becoming accounts Magpie keeps retrying, and nodes that
// share one egress IP keep only the lowest-latency account (Zen meters the
// free allowance by egress address, not by account).
async function probePlannedEntries(
  entries,
  { magpieDir, probeNodes, probeTargetUrl, probeTimeoutMs, probeConcurrency, labelOf },
) {
  const nodeByEntry = new Map();
  const nodes = [];
  for (const entry of entries) {
    const binding =
      entry.bindingProxyRef ||
      resolveMagpieProxyUrl(magpieDir, entry.proxyRef || "");
    if (!binding || binding === DIRECT_PROXY) continue;
    const node = {
      name: String(entry.accountName || entry.defaultName || "proxy"),
      bindingProxyRef: binding,
    };
    nodes.push(node);
    nodeByEntry.set(entry, node);
  }
  if (nodes.length === 0) return { kept: entries, skipped: [] };
  let results;
  try {
    results = await probeNodes(nodes, probeTargetUrl, {
      timeoutMs: probeTimeoutMs,
      concurrency: probeConcurrency,
    });
  } catch {
    // A probe harness failure must not drop every entry.
    return { kept: entries, skipped: [] };
  }
  const probedByNode = new Map();
  nodes.forEach((node, index) => {
    const res = Array.isArray(results) ? results[index] : undefined;
    if (res) probedByNode.set(node, res);
  });

  const skipped = [];
  const healthy = [];
  const unprobed = [];
  for (const entry of entries) {
    const node = nodeByEntry.get(entry);
    if (!node) {
      unprobed.push(entry);
      continue;
    }
    const res = probedByNode.get(node);
    if (!res) {
      unprobed.push(entry);
      continue;
    }
    if (!res.healthy) {
      skipped.push({ entry, error: `探活失败：${res.lastError || "无法连接"}` });
      continue;
    }
    healthy.push({
      entry,
      latencyMs: Number(res.latencyMs) || 0,
      exitIp: typeof res.exitIp === "string" ? res.exitIp.trim() : "",
    });
  }

  const bestByIp = new Map();
  for (const item of healthy) {
    if (!item.exitIp) continue;
    const previous = bestByIp.get(item.exitIp);
    if (!previous || item.latencyMs < previous.latencyMs) bestByIp.set(item.exitIp, item);
  }
  const keptHealthy = new Set();
  for (const item of healthy) {
    if (!item.exitIp) {
      keptHealthy.add(item.entry);
      continue;
    }
    const best = bestByIp.get(item.exitIp);
    if (best === item) {
      keptHealthy.add(item.entry);
      continue;
    }
    skipped.push({
      entry: item.entry,
      error: `出口 IP ${item.exitIp} 与「${labelOf(best.entry)}」相同，已跳过`,
    });
  }
  const kept = entries.filter((entry) => unprobed.includes(entry) || keptHealthy.has(entry));
  return { kept, skipped };
}

export async function syncProxyAccounts({
  magpieDir,
  client,
  isMagpieHost = false,
  currentSlot = "",
  scope = "all",
  proxyRefs = [],
  returnPrimary = false,
  pluginProviderId = "zen-free-multi",
  probeBeforeImport = false,
  probeNodes,
  probeTargetUrl = "",
  probeTimeoutMs = 5_000,
  probeConcurrency = 8,
}) {
  if (!magpieDir) {
    return {
      ok: false,
      error: "未检测到 Magpie 配置目录，无法读取 Magpie 代理列表。",
    };
  }
  const { proxies } = readMagpieProxies(magpieDir);
  const picked = Array.isArray(proxyRefs) && proxyRefs.length > 0
    ? proxies.filter((item) => proxyRefs.includes(item.ref) || proxyRefs.includes(item.id))
    : null;
  const targets = picked
    ? picked.map((item) => ({
        kind: "saved",
        proxyId: item.id,
        proxyRef: item.ref,
        proxyName: item.name,
        url: item.url,
      }))
    : selectBatchTargets(proxies, scope);
  if (targets.length === 0) {
    return {
      ok: false,
      error:
        "Magpie 中尚未配置任何保存的 IP 代理。请先在「设置 → 代理」中添加代理，或改用「选择单个代理新增账号」。",
    };
  }
  const existing = readZenFreeAccounts(magpieDir, pluginProviderId);
  const existingBySlot = new Map(existing.map((item) => [item.slotKey, item]));
  const usedSlots = new Set(existing.map((item) => item.slotKey));
  const usedLowerNames = new Set(existing.map((item) => item.lowerName).filter(Boolean));
  const matchedSlots = new Set();

  const plan = [];
  for (const target of targets) {
    // Prefer matching by live providers.json binding first so manual proxy
    // re-assignments made in Magpie's UI are respected instead of reverted.
    const match =
      existing.find(
        (item) =>
          !matchedSlots.has(item.slotKey) &&
          item.liveProxyRef &&
          item.liveProxyRef === target.proxyRef,
      ) ??
      existing.find(
        (item) =>
          !matchedSlots.has(item.slotKey) &&
          !item.liveProxyRef &&
          ((item.proxyId && item.proxyId === target.proxyId) ||
            (item.metaProxyRef && item.metaProxyRef === target.proxyRef)),
      );
    if (match) {
      matchedSlots.add(match.slotKey);
      const accountName =
        match.accountName || allocateAccountName(target.proxyName, usedLowerNames, target.proxyId);
      const auth = buildAccountAuth({
        accountName,
        proxyId: target.proxyId,
        proxyRef: target.proxyRef,
        proxyName: target.proxyName,
        source: "magpie-proxy-batch",
      });
      const authChanged = JSON.stringify(match.auth) !== JSON.stringify(auth);
      plan.push({
        status: "updated",
        authChanged,
        slotKey: match.slotKey,
        accountName,
        auth,
        proxyRef: target.proxyRef,
        proxyName: target.proxyName,
      });
      continue;
    }
    const accountName = allocateAccountName(target.proxyName, usedLowerNames, target.proxyId);
    const slotKey = allocateSlotKey(pluginProviderId, usedSlots, currentSlot, target.proxyId);
    const auth = buildAccountAuth({
      accountName,
      proxyId: target.proxyId,
      proxyRef: target.proxyRef,
      proxyName: target.proxyName,
      source: "magpie-proxy-batch",
    });
    plan.push({
      status: "added",
      authChanged: true,
      slotKey,
      accountName,
      auth,
      proxyRef: target.proxyRef,
      proxyName: target.proxyName,
    });
  }

  let finalPlan = plan;
  let skipped = [];
  if (probeBeforeImport && typeof probeNodes === "function" && probeTargetUrl) {
    const added = plan.filter((item) => item.status === "added");
    const probed = await probePlannedEntries(added, {
      magpieDir,
      probeNodes,
      probeTargetUrl,
      probeTimeoutMs,
      probeConcurrency,
      labelOf: (entry) => entry.accountName,
    });
    const keptAdded = new Set(probed.kept);
    finalPlan = plan.filter((item) => item.status !== "added" || keptAdded.has(item));
    skipped = probed.skipped.map(({ entry, error }) => ({
      accountName: entry.accountName,
      proxyRef: entry.proxyRef,
      error,
    }));
  }
  if (finalPlan.length === 0) {
    return {
      ok: false,
      error: skipped.length > 0
        ? `所有新代理均未通过探活：${skipped[0].error}`
        : "没有可同步的代理账号。",
      skipped,
    };
  }

  // Write providers.json first so every account's proxy binding is ready before
  // Magpie receives auth events and queries models/usage for the new accounts.
  bindAccountProxies(
    magpieDir,
    finalPlan.map((item) => ({ accountName: item.accountName, proxyRef: item.proxyRef })),
    pluginProviderId,
  );

  let primary = null;
  if (returnPrimary) {
    // Prefer returning a newly added item so host.js saves it cleanly to
    // currentSlot; if all existed already, prefer one stored at the bare
    // provider slot (or the first item) so host.js's settle() merges cleanly.
    primary =
      finalPlan.find((item) => item.status === "added") ??
      finalPlan.find((item) => item.slotKey === pluginProviderId) ??
      finalPlan[0];
  }

  const toPersist = finalPlan.filter((item) => {
    if (primary && item === primary) return false;
    if (item.status === "added") return true;
    const prev = existingBySlot.get(item.slotKey)?.auth;
    return JSON.stringify(prev) !== JSON.stringify(item.auth);
  });

  await persistExtraAccounts({
    magpieDir,
    client,
    isMagpieHost,
    pluginProviderId,
    currentSlot,
    entries: toPersist,
  });

  const added = finalPlan.filter((item) => item.status === "added").length;
  const updated = finalPlan.length - added;
  return {
    ok: true,
    primary,
    added,
    updated,
    total: finalPlan.length,
    skipped,
    accounts: finalPlan.map((item) => ({
      accountName: item.accountName,
      proxyRef: item.proxyRef,
      proxyName: item.proxyName,
      status: item.status,
    })),
  };
}

const MAX_IMPORT_FILE_BYTES = 4 << 20;
const CSV_HEADER_NAMES = new Set(["name", "label", "alias", "account", "remark", "名称", "账号", "备注"]);
const CSV_HEADER_URLS = new Set(["url", "proxy", "address", "server", "endpoint", "代理", "地址"]);

export function externalProxyFingerprint(bindingProxyRef) {
  const value = String(bindingProxyRef ?? "").trim();
  if (!value || value === DIRECT_PROXY) return DIRECT_PROXY;
  return `ext:${createHash("sha256").update(value).digest("hex").slice(0, 12)}`;
}

function redactInlineText(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, "$1***@")
    .replace(/^[^:@/\s]+:[^@/\s]+@/, "***@")
    .replace(/^([^:\s]+:\d+):[^:\s]+:.+$/, "$1:***")
    .slice(0, 80);
}

function buildUrlWithCredentials(rawUrl, user = "", pass = "") {
  const trimmed = String(rawUrl ?? "").trim();
  if (/^ssh:\/\//i.test(trimmed)) {
    throw new Error("ssh:// 代理需先添加到 Magpie「设置 → 代理」，外部导入仅支持 http/https/socks5");
  }
  const normalized = normalizeCustomProxyUrl(trimmed);
  const parsed = new URL(normalized);
  let hashName = "";
  if (parsed.hash) {
    try {
      hashName = decodeURIComponent(parsed.hash.slice(1)).trim();
    } catch {
      hashName = parsed.hash.slice(1).trim();
    }
    parsed.hash = "";
  }
  const u = typeof user === "string" ? user : "";
  const p = typeof pass === "string" ? pass : "";
  if ((u || p) && !parsed.username && !parsed.password) {
    parsed.username = u;
    parsed.password = p;
  }
  const href =
    parsed.pathname === "/" && !parsed.search && !parsed.hash
      ? parsed.href.replace(/\/$/, "")
      : parsed.href;
  return { bindingProxyRef: href, host: parsed.host, hashName };
}

function expandShorthandProxy(rawProxy) {
  const value = String(rawProxy ?? "").trim();
  if (!value) return value;
  // Scheme + host:port:user:pass (e.g. socks5://1.2.3.4:1080:user:pass)
  const schemeFourPart = /^(https?|socks5h?):\/\/([^:/\s@]+):(\d{1,5}):([^:@\s]+):(.+)$/i.exec(value);
  if (schemeFourPart) {
    const [, scheme, host, port, user, pass] = schemeFourPart;
    return `${scheme.toLowerCase()}://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
  }
  // Bare host:port:user:pass (e.g. 1.2.3.4:8080:user:pass)
  if (!value.includes("://") && !value.includes("@")) {
    const fourPart = /^([^:/\s]+):(\d{1,5}):([^:\s]+):(.+)$/.exec(value);
    if (fourPart) {
      const [, host, port, user, pass] = fourPart;
      return `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
    }
  }
  return value;
}

function looksLikeProxyToken(token) {
  const value = String(token ?? "").trim();
  if (!value) return false;
  if (value.toLowerCase() === DIRECT_PROXY) return true;
  if (/^(https?|socks5h?|ssh):\/\//i.test(value)) return true;
  if (/^[^:@/\s]+:[^@/\s]+@[^:/\s]+:\d{1,5}$/.test(value)) return true;
  if (/^[^:/\s]+:\d{1,5}(?::[^:\s]+:.+)?$/.test(value)) return true;
  return false;
}

function parseSingleProxySpec(rawProxy, explicitName = "", extraUser = "", extraPass = "") {
  const value = String(rawProxy ?? "").trim();
  const cleanName = sanitizeAccountLabel(explicitName);
  if (!value) {
    return { ok: false, label: cleanName || "(空行)", error: "缺少代理地址" };
  }
  if (value.toLowerCase() === DIRECT_PROXY) {
    return {
      ok: true,
      explicitName: cleanName,
      defaultName: cleanName || "Direct",
      bindingProxyRef: DIRECT_PROXY,
      storedProxyRef: DIRECT_PROXY,
      proxyId: DIRECT_PROXY,
      proxyName: cleanName || "Direct",
    };
  }
  if (value.startsWith(PROXY_REF_PREFIX)) {
    return {
      ok: false,
      label: cleanName || value,
      error: "外部导入仅支持具体代理地址（http/https/socks5/direct），不支持 @代理ID 引用",
    };
  }
  try {
    const expanded = expandShorthandProxy(value);
    const { bindingProxyRef, host, hashName } = buildUrlWithCredentials(
      expanded,
      extraUser,
      extraPass,
    );
    const storedProxyRef = sanitizeProxyUrl(bindingProxyRef);
    const preferred = cleanName || sanitizeAccountLabel(hashName);
    return {
      ok: true,
      explicitName: preferred,
      defaultName: preferred || host || storedProxyRef,
      bindingProxyRef,
      storedProxyRef,
      proxyId: externalProxyFingerprint(bindingProxyRef),
      proxyName: preferred || host || storedProxyRef,
    };
  } catch (error) {
    return {
      ok: false,
      label: cleanName || redactInlineText(value),
      error: error?.message || "代理地址格式无效",
    };
  }
}

function parseProxyLine(rawLine) {
  let line = stripBom(String(rawLine ?? "")).trim();
  if (!line || line.startsWith("#") || line.startsWith("//")) return null;
  if (
    (line.startsWith('"') && line.endsWith('"') && line.length >= 2) ||
    (line.startsWith("'") && line.endsWith("'") && line.length >= 2)
  ) {
    line = line.slice(1, -1).trim();
  }
  if (!line) return null;

  let inlineCommentName = "";
  const commentMatch = /^(.+?)\s+#\s*(.+)$/.exec(line);
  if (commentMatch) {
    line = commentMatch[1].trim();
    inlineCommentName = commentMatch[2].trim();
  }

  let explicitName = inlineCommentName;
  let proxyPart = line;

  // Format: name|proxy or name\tproxy
  if (line.includes("|") || line.includes("\t")) {
    const sep = line.includes("|") ? "|" : "\t";
    const idx = line.indexOf(sep);
    const left = line.slice(0, idx).trim();
    const right = line.slice(idx + 1).trim();
    if (left && right) {
      explicitName = left;
      proxyPart = right;
    }
  } else if (line.includes(",")) {
    const idx = line.indexOf(",");
    const left = line.slice(0, idx).trim();
    const right = line.slice(idx + 1).trim();
    if (
      CSV_HEADER_NAMES.has(left.toLowerCase()) &&
      CSV_HEADER_URLS.has(right.toLowerCase())
    ) {
      return null;
    }
    if (left && right && !looksLikeProxyToken(left)) {
      explicitName = left;
      proxyPart = right;
    }
  } else {
    // Format: name=proxy (only when the left side has no ':' or '/' so
    // passwords containing '=' in host:port:user:p=ss or URLs are never split)
    const eqMatch = /^([^=/:]+?)\s*=\s*(.+)$/.exec(line);
    if (eqMatch && !looksLikeProxyToken(eqMatch[1])) {
      explicitName = eqMatch[1].trim();
      proxyPart = eqMatch[2].trim();
    } else {
      // Format: name <spaces> scheme://...
      const spacedScheme = /^([^\s]+(?:\s+[^\s]+)*?)\s+((?:https?|socks5h?|ssh):\/\/\S+|direct)$/i.exec(line);
      if (spacedScheme && !looksLikeProxyToken(spacedScheme[1])) {
        explicitName = spacedScheme[1].trim();
        proxyPart = spacedScheme[2].trim();
      }
    }
  }

  return parseSingleProxySpec(proxyPart, explicitName);
}

function parseProxyObject(obj) {
  if (!isObjectRecord(obj)) {
    return { ok: false, label: String(obj ?? ""), error: "无效的代理 JSON 条目" };
  }
  const name = sanitizeAccountLabel(obj.name ?? obj.label ?? obj.alias ?? obj.account ?? "");
  if (Array.isArray(obj.members) && obj.members.length > 0) {
    return {
      ok: false,
      label: name || String(obj.id ?? "group"),
      error: "代理分组需在 Magpie「设置 → 代理」中使用，无法作为独立外部代理 URL 导入",
    };
  }
  const user = typeof (obj.user ?? obj.username) === "string" ? (obj.user ?? obj.username) : "";
  const pass = typeof (obj.pass ?? obj.password) === "string" ? (obj.pass ?? obj.password) : "";
  let rawUrl = obj.url ?? obj.proxy ?? obj.address ?? obj.server ?? obj.endpoint ?? "";
  if (!rawUrl && obj.host) {
    const scheme = String(obj.protocol ?? obj.type ?? obj.scheme ?? "http")
      .trim()
      .toLowerCase()
      .replace(/:\/\/$/, "");
    const host = String(obj.host).trim();
    const port = obj.port != null && String(obj.port).trim() ? `:${String(obj.port).trim()}` : "";
    rawUrl = `${scheme}://${host}${port}`;
  }
  return parseSingleProxySpec(rawUrl, name, user, pass);
}

function splitPlainTextEntries(text) {
  const items = [];
  for (const rawLine of stripBom(String(text ?? "")).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;
    // Semicolon-separated list on one line
    if (line.includes(";")) {
      for (const seg of line.split(";")) {
        if (seg.trim()) items.push(seg.trim());
      }
      continue;
    }
    // Comma-separated list of proxies vs "name,proxy" CSV row
    if (line.includes(",") && !line.includes("|") && !line.includes("\t")) {
      const parts = line.split(",").map((part) => part.trim()).filter(Boolean);
      if (parts.length >= 2 && parts.every(looksLikeProxyToken)) {
        items.push(...parts);
        continue;
      }
    }
    // Whitespace-separated list of proxies on one line (without swallowing "name url" or "url # name")
    if (/\s/.test(line) && !line.includes("|") && !line.includes("\t") && !line.includes("#")) {
      const parts = line.split(/\s+/).filter(Boolean);
      if (parts.length >= 2 && parts.every(looksLikeProxyToken)) {
        items.push(...parts);
        continue;
      }
    }
    items.push(line);
  }
  return items;
}

export function parseImportedProxies(rawTexts) {
  const texts = Array.isArray(rawTexts) ? rawTexts : [rawTexts];
  const entries = [];
  const errors = [];
  const seenBinding = new Set();

  const record = (parsed) => {
    if (!parsed) return;
    if (!parsed.ok) {
      errors.push({ label: parsed.label, error: parsed.error });
      return;
    }
    if (seenBinding.has(parsed.bindingProxyRef)) return;
    seenBinding.add(parsed.bindingProxyRef);
    entries.push(parsed);
  };

  for (const raw of texts) {
    if (typeof raw !== "string") continue;
    const trimmed = stripBom(raw).trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      let json;
      try {
        json = JSON.parse(trimmed);
      } catch {
        errors.push({ label: "JSON", error: "JSON 格式解析失败，请检查括号与引号" });
        continue;
      }
      if (Array.isArray(json)) {
        for (const item of json) {
          record(typeof item === "string" ? parseProxyLine(item) : parseProxyObject(item));
        }
      } else if (isObjectRecord(json) && Array.isArray(json.proxies)) {
        for (const item of json.proxies) {
          record(typeof item === "string" ? parseProxyLine(item) : parseProxyObject(item));
        }
      } else if (isObjectRecord(json)) {
        record(parseProxyObject(json));
      } else {
        errors.push({ label: "JSON", error: "未在 JSON 中找到有效的代理列表" });
      }
      continue;
    }
    for (const piece of splitPlainTextEntries(trimmed)) {
      record(parseProxyLine(piece));
    }
  }

  return { entries, errors };
}

function expandLocalPath(rawPath) {
  let value = String(rawPath ?? "").trim();
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    value = value.slice(1, -1).trim();
  }
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

function looksLikeFilePath(value) {
  if (!value || /[\r\n]/.test(value) || value.includes("://")) return false;
  if (looksLikeProxyToken(value)) return false;
  return (
    value.startsWith("/") ||
    value.startsWith("~/") ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    /\.(txt|json|csv|list|conf)$/i.test(value)
  );
}

export function readExternalProxySource(rawInput) {
  const raw = String(rawInput ?? "").trim();
  if (!raw) {
    return { ok: false, error: "请输入本地代理文件路径，或直接粘贴代理地址列表。" };
  }
  if (!/[\r\n]/.test(raw) && !raw.includes("://")) {
    const expanded = expandLocalPath(raw);
    const resolved = expanded ? resolve(expanded) : "";
    let stat = null;
    try {
      stat = resolved ? statSync(resolved) : null;
    } catch {}
    if (stat?.isFile()) {
      if (stat.size > MAX_IMPORT_FILE_BYTES) {
        return { ok: false, error: `代理文件过大（超过 4 MB）：${resolved}` };
      }
      return { ok: true, text: readFileSync(resolved, "utf8"), fromFile: resolved };
    }
    if (looksLikeFilePath(expanded)) {
      return { ok: false, error: `未找到指定的代理文件：${expanded}` };
    }
  }
  return { ok: true, text: raw, fromFile: "" };
}

export async function importExternalProxies({
  magpieDir,
  texts,
  client,
  isMagpieHost = false,
  currentSlot = "",
  persistMode = "method",
  pluginProviderId = "zen-free-multi",
  probeBeforeImport = false,
  probeNodes,
  probeTargetUrl = "",
  probeTimeoutMs = 5_000,
  probeConcurrency = 8,
}) {
  const parsed = parseImportedProxies(texts);
  const errors = parsed.errors;
  let entries = parsed.entries;
  if (entries.length === 0) {
    const firstErr = errors[0]?.error;
    if (persistMode === "auth-import") {
      return errors.length > 0
        ? errors.map((item) => ({ type: "failed", accountId: item.label, error: item.error }))
        : [{ type: "failed", accountId: "", error: "未在导入内容中解析到有效代理地址" }];
    }
    return {
      ok: false,
      error: firstErr
        ? `未能解析有效代理：${firstErr}`
        : "未解析到有效的代理地址。支持每行一条（如 http://host:port、socks5://user:pass@host:port、名称=代理地址、host:port:user:pass）或 JSON 数组。",
    };
  }

  if (probeBeforeImport && typeof probeNodes === "function" && probeTargetUrl) {
    const probed = await probePlannedEntries(entries, {
      magpieDir,
      probeNodes,
      probeTargetUrl,
      probeTimeoutMs,
      probeConcurrency,
      labelOf: (entry) => entry.explicitName || entry.defaultName,
    });
    entries = probed.kept;
    for (const { entry, error } of probed.skipped) {
      errors.push({ label: entry.explicitName || entry.defaultName, error });
    }
    if (entries.length === 0) {
      const firstErr = errors[0]?.error;
      if (persistMode === "auth-import") {
        return errors.map((item) => ({ type: "failed", accountId: item.label, error: item.error }));
      }
      return {
        ok: false,
        error: firstErr ? `没有代理通过探活：${firstErr}` : "没有代理通过探活。",
      };
    }
  }

  const existing = readZenFreeAccounts(magpieDir, pluginProviderId);
  const existingBySlot = new Map(existing.map((item) => [item.slotKey, item]));
  const usedSlots = new Set(existing.map((item) => item.slotKey));
  const usedLowerNames = new Set(existing.map((item) => item.lowerName).filter(Boolean));
  const matchedSlots = new Set();

  const plan = [];
  for (const entry of entries) {
    const explicitLower = entry.explicitName ? entry.explicitName.toLowerCase() : "";
    const match =
      existing.find(
        (item) =>
          !matchedSlots.has(item.slotKey) &&
          item.liveProxyRef &&
          item.liveProxyRef === entry.bindingProxyRef,
      ) ??
      existing.find(
        (item) =>
          !matchedSlots.has(item.slotKey) &&
          item.proxyId &&
          item.proxyId === entry.proxyId,
      ) ??
      (explicitLower
        ? existing.find(
            (item) => !matchedSlots.has(item.slotKey) && item.lowerName === explicitLower,
          )
        : undefined);

    if (match) {
      matchedSlots.add(match.slotKey);
      const accountName =
        match.accountName || allocateAccountName(entry.defaultName, usedLowerNames);
      const auth = buildAccountAuth({
        accountName,
        proxyId: entry.proxyId,
        proxyRef: entry.storedProxyRef,
        proxyName: entry.proxyName,
        source: "external-proxy-import",
      });
      plan.push({
        status: "updated",
        slotKey: match.slotKey,
        accountName,
        auth,
        bindingProxyRef: entry.bindingProxyRef,
        proxyName: entry.proxyName,
      });
      continue;
    }

    const accountName = allocateAccountName(entry.defaultName, usedLowerNames);
    const slotKey = allocateSlotKey(pluginProviderId, usedSlots, currentSlot, entry.proxyId);
    const auth = buildAccountAuth({
      accountName,
      proxyId: entry.proxyId,
      proxyRef: entry.storedProxyRef,
      proxyName: entry.proxyName,
      source: "external-proxy-import",
    });
    plan.push({
      status: "added",
      slotKey,
      accountName,
      auth,
      bindingProxyRef: entry.bindingProxyRef,
      proxyName: entry.proxyName,
    });
  }

  // Bind directly in providers.json (accountProxies) without touching settings.json global proxies.
  if (magpieDir) {
    bindAccountProxies(
      magpieDir,
      plan.map((item) => ({ accountName: item.accountName, proxyRef: item.bindingProxyRef })),
      pluginProviderId,
    );
  }

  if (persistMode === "auth-import") {
    return [
      ...plan.map((item) => ({
        type: "success",
        key: "public",
        accountId: item.accountName,
        metadata: item.auth.metadata,
      })),
      ...errors.map((item) => ({
        type: "failed",
        accountId: item.label,
        error: item.error,
      })),
    ];
  }

  const primary =
    plan.find((item) => item.status === "added") ??
    plan.find((item) => item.slotKey === pluginProviderId) ??
    plan[0];

  const toPersist = plan.filter((item) => {
    if (item === primary) return false;
    if (item.status === "added") return true;
    const prev = existingBySlot.get(item.slotKey)?.auth;
    return JSON.stringify(prev) !== JSON.stringify(item.auth);
  });

  await persistExtraAccounts({
    magpieDir,
    client,
    isMagpieHost,
    pluginProviderId,
    currentSlot,
    entries: toPersist,
  });

  const added = plan.filter((item) => item.status === "added").length;
  return {
    ok: true,
    primary,
    added,
    updated: plan.length - added,
    failed: errors.length,
    total: plan.length,
    errors,
  };
}

