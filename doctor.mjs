// One report to answer "why is this pool not working?" without reading four
// JSON files by hand: what each subscription holds, which slots share one
// egress address (one allowance), which are cooling from a 429, and when each
// was last refreshed or rotated.
//
// Offline by design: it reads what the last probe wrote and never opens a
// socket, so it is safe to call from a card action or a cron'd script.

import {
  isPausedSlot,
  readClashSubscriptions,
  summarizeClashSubscription,
} from "./clash-subscriptions.mjs";
import { cooldownText, cooldownTextZh, readHealth, summarizeHealth } from "./proxy-health.mjs";
import { summarizePausedAccounts } from "./account-pause.mjs";

function formatWhen(ts) {
  const value = Number(ts) || 0;
  if (!value) return "";
  return new Date(value).toISOString().replace("T", " ").slice(0, 16) + "Z";
}

function formatAge(ts, now) {
  const value = Number(ts) || 0;
  if (!value) return "";
  return formatSpan(now - value);
}

function formatSpan(ms) {
  const minutes = Math.max(0, Math.round((Number(ms) || 0) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 60 * 48) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / (60 * 24))}d`;
}

function sharedAddresses(nodes) {
  const byIp = new Map();
  for (const node of nodes ?? []) {
    const ip = typeof node?.exitIp === "string" ? node.exitIp.trim() : "";
    if (!ip || !node?.healthy) continue;
    const list = byIp.get(ip) ?? [];
    list.push(node.name);
    byIp.set(ip, list);
  }
  return [...byIp.entries()]
    .filter(([, names]) => names.length > 1)
    .map(([ip, names]) => ({ ip, names }));
}

export function buildDoctorReport(magpieDir, { now = Date.now() } = {}) {
  const subs = readClashSubscriptions(magpieDir);
  const health = summarizeHealth(magpieDir, now);
  const pausedAccounts = summarizePausedAccounts(magpieDir, now);
  const subscriptions = [];
  const findings = [];

  for (const sub of subs) {
    const summary = summarizeClashSubscription(sub, now);
    const healthy = (sub.nodes ?? []).filter((n) => n?.healthy);
    const known = healthy.filter((n) => typeof n?.exitIp === "string" && n.exitIp.trim());
    const distinct = new Set(known.map((n) => n.exitIp.trim())).size;
    const unknown = healthy.length - known.length;
    const shared = sharedAddresses(sub.nodes);
    const coolingSlots = health.accounts.filter(
      (item) => item.cooling && item.subId === sub.id,
    ).length;
    const pausedSlots = (sub.slots ?? []).filter(isPausedSlot);
    const nextRetryAt = pausedSlots.reduce((soonest, slot) => {
      const at = Number(slot.nextRetryAt) || 0;
      if (!at) return soonest;
      return soonest === 0 || at < soonest ? at : soonest;
    }, 0);

    const refreshMin = Number(sub.refreshEveryMin) || 0;
    const rotateMin = Number(sub.rotateEveryMin) || 0;
    const refreshAgeMs = now - (Number(sub.lastRefreshedAt) || 0);
    const rotateAgeMs = now - (Number(sub.lastRotatedAt) || 0);
    const staleRefresh = refreshMin > 0 && refreshAgeMs > refreshMin * 60_000 * 2;
    const rotateDue = rotateMin > 0 && rotateAgeMs > rotateMin * 60_000;

    subscriptions.push({
      id: sub.id,
      name: sub.name,
      slots: summary.activeSlots,
      pausedSlots: pausedSlots.length,
      nextRetryAt,
      targetSlots: summary.targetSlots,
      healthy: healthy.length,
      total: summary.totalCount,
      distinctAddresses: distinct,
      unknownAddresses: unknown,
      shared,
      coolingSlots,
      expired: summary.expired,
      expire: Number(sub.userinfo?.expire) || 0,
      traffic: { total: Number(sub.userinfo?.total) || 0, used: (Number(sub.userinfo?.upload) || 0) + (Number(sub.userinfo?.download) || 0) },
      rotateMin,
      refreshMin,
      staleRefresh,
      rotateDue,
      lastRefreshedAt: Number(sub.lastRefreshedAt) || 0,
      lastRotatedAt: Number(sub.lastRotatedAt) || 0,
      lastError: String(sub.lastError ?? ""),
    });

    if (summary.expired) findings.push({ level: "error", code: "subscription-expired", sub: sub.name });
    if (sub.lastError) findings.push({ level: "error", code: "last-error", sub: sub.name, detail: sub.lastError });
    if (shared.length > 0) {
      findings.push({ level: "warn", code: "shared-exit-ip", sub: sub.name, detail: shared });
    }
    if (unknown > 0) {
      findings.push({ level: "info", code: "unknown-exit-ip", sub: sub.name, count: unknown });
    }
    if (summary.activeSlots < summary.targetSlots) {
      findings.push({
        level: "warn",
        code: "slots-below-target",
        sub: sub.name,
        slots: summary.activeSlots,
        target: summary.targetSlots,
      });
    }
    if (staleRefresh) findings.push({ level: "warn", code: "stale-refresh", sub: sub.name, at: Number(sub.lastRefreshedAt) || 0 });
    if (coolingSlots > 0) findings.push({ level: "warn", code: "cooling-slots", sub: sub.name, count: coolingSlots });
    if (pausedSlots.length > 0) {
      findings.push({
        level: "warn",
        code: "slots-paused",
        sub: sub.name,
        count: pausedSlots.length,
        at: nextRetryAt,
      });
    }
  }

  // Accounts the plugin knows about but no imported subscription claims: direct
  // accounts and external-file accounts live here.
  const scopedNames = new Set();
  for (const sub of subs) {
    for (const slot of sub.slots ?? []) {
      if (slot?.accountName) scopedNames.add(String(slot.accountName).toLowerCase());
    }
  }
  const otherAccounts = health.accounts.filter(
    (item) => item.accountName && !scopedNames.has(item.accountName.toLowerCase()),
  );

  if (health.cooling > 0) {
    findings.push({ level: "warn", code: "cooling-accounts", count: health.cooling });
  }
  if (pausedAccounts.length > 0) {
    const nextRetryAt = pausedAccounts.reduce((soonest, account) => {
      const at = Number(account.nextRetryAt) || 0;
      if (!at) return soonest;
      return soonest === 0 || at < soonest ? at : soonest;
    }, 0);
    findings.push({
      level: "warn",
      code: "accounts-paused",
      count: pausedAccounts.length,
      at: nextRetryAt,
    });
  }

  return {
    at: now,
    subscriptions,
    accounts: health.accounts,
    otherAccounts,
    pausedAccounts,
    findings,
    totals: {
      subscriptions: subscriptions.length,
      slots: subscriptions.reduce((sum, sub) => sum + sub.slots, 0),
      pausedSlots: subscriptions.reduce((sum, sub) => sum + sub.pausedSlots, 0),
      pausedAccounts: pausedAccounts.length,
      healthyNodes: subscriptions.reduce((sum, sub) => sum + sub.healthy, 0),
      distinctAddresses: subscriptions.reduce((sum, sub) => sum + sub.distinctAddresses, 0),
      cooling: health.cooling,
      limited: health.limited,
      findings: findings.length,
    },
  };
}

const FINDING_LABELS = {
  "subscription-expired": {
    en: (f) => `subscription [${f.sub}] has expired`,
    zh: (f) => `订阅「${f.sub}」已到期`,
  },
  "last-error": {
    en: (f) => `[${f.sub}] last error: ${f.detail}`,
    zh: (f) => `「${f.sub}」最近一次错误：${f.detail}`,
  },
  "shared-exit-ip": {
    en: (f) =>
      `[${f.sub}] ${f.detail.length} egress address(es) shared by several nodes: ${f.detail
        .map((item) => `${item.ip} (${item.names.join(", ")})`)
        .join("; ")} — one allowance each`,
    zh: (f) =>
      `「${f.sub}」有 ${f.detail.length} 个出口 IP 被多个节点共用：${f.detail
        .map((item) => `${item.ip}（${item.names.join("、")}）`)
        .join("；")}，只算一份额度`,
  },
  "unknown-exit-ip": {
    en: (f) => `[${f.sub}] ${f.count} healthy node(s) could not report an egress address (kept as separate slots)`,
    zh: (f) => `「${f.sub}」有 ${f.count} 个可用节点未能上报出口 IP（仍各自占用槽位）`,
  },
  "slots-below-target": {
    en: (f) => `[${f.sub}] ${f.slots}/${f.target} slots active — not enough distinct egress addresses`,
    zh: (f) => `「${f.sub}」槽位 ${f.slots}/${f.target} —— 可用出口 IP 不足`,
  },
  "stale-refresh": {
    en: (f) => `[${f.sub}] not refreshed since ${formatWhen(f.at)}`,
    zh: (f) => `「${f.sub}」自 ${formatWhen(f.at)} 后未刷新`,
  },
  "cooling-slots": {
    en: (f) => `[${f.sub}] ${f.count} slot(s) cooling from a 429`,
    zh: (f) => `「${f.sub}」有 ${f.count} 个槽位处于 429 冷却`,
  },
  "cooling-accounts": {
    en: (f) => `${f.count} account(s) cooling until their daily allowance resets`,
    zh: (f) => `${f.count} 个账号的 429 冷却尚未结束`,
  },
  "slots-paused": {
    en: (f) =>
      `[${f.sub}] ${f.count} slot(s) paused after a failed probe — next retry ${formatWhen(f.at) || "soon"}`,
    zh: (f) =>
      `「${f.sub}」有 ${f.count} 个槽位因探活失败已暂停 —— 下次重试 ${formatWhen(f.at) || "即将"}`,
  },
  "accounts-paused": {
    en: (f) =>
      `${f.count} standalone account(s) paused after network failures — next retry ${formatWhen(f.at) || "soon"}`,
    zh: (f) =>
      `${f.count} 个独立账号因网络失败已暂停并退出调度 —— 下次重试 ${formatWhen(f.at) || "即将"}`,
  },
};

// One finding as a sentence, for the dashboard's structured report card.
export function doctorFindingText(finding, lang = "en") {
  const label = FINDING_LABELS[finding?.code];
  const say = label?.[lang === "zh" ? "zh" : "en"];
  if (typeof say === "function") return say(finding);
  return lang === "zh" ? "发现异常" : "Finding";
}

// The same report in either language, one line per fact so a card or a terminal
// keeps it readable.
export function formatDoctorReport(report, lang = "en") {
  const zh = lang === "zh";
  const lines = [];
  const hourHand = (ts) => formatWhen(ts);

  const header = zh
    ? [
        `OpenCode Zen Free 体检`,
        `订阅 ${report.totals.subscriptions} 个`,
        `订阅槽位 ${report.totals.slots} 个`,
        ...(report.totals.pausedSlots > 0 ? [`暂停 ${report.totals.pausedSlots} 个`] : []),
        `订阅可用节点 ${report.totals.healthyNodes} 个`,
        `订阅独立出口 ${report.totals.distinctAddresses} 个`,
        ...(report.totals.pausedAccounts > 0 ? [`暂停账号 ${report.totals.pausedAccounts} 个`] : []),
        `冷却 ${report.totals.cooling} 个`,
      ]
    : [
        `OpenCode Zen Free doctor`,
        `${report.totals.subscriptions} subscription(s)`,
        `${report.totals.slots} subscription slot(s)`,
        ...(report.totals.pausedSlots > 0 ? [`${report.totals.pausedSlots} paused`] : []),
        `${report.totals.healthyNodes} subscription healthy node(s)`,
        `${report.totals.distinctAddresses} subscription distinct egress`,
        ...(report.totals.pausedAccounts > 0 ? [`${report.totals.pausedAccounts} paused account(s)`] : []),
        `${report.totals.cooling} cooling`,
      ];
  lines.push(header.join(" · "));

  for (const sub of report.subscriptions) {
    if (zh) {
      const parts = [
        `[${sub.name}]`,
        `槽位 ${sub.slots}/${sub.targetSlots}`,
        sub.pausedSlots > 0 ? `暂停 ${sub.pausedSlots}` : "",
        `可用 ${sub.healthy}/${sub.total}`,
        `独立出口 ${sub.distinctAddresses}`,
        sub.expire ? (sub.expired ? `已到期 ${formatWhen(sub.expire * 1000).slice(0, 10)}` : `到期 ${formatWhen(sub.expire * 1000).slice(0, 10)}`) : "",
        sub.traffic.total > 0
          ? `流量 ${Math.round((sub.traffic.total - sub.traffic.used) / 1024 ** 3)}/${Math.round(sub.traffic.total / 1024 ** 3)} GB`
          : "",
        sub.rotateMin > 0 ? `轮转 ${sub.rotateMin}m` : "手动轮转",
        sub.lastRefreshedAt ? `上次刷新 ${formatAge(sub.lastRefreshedAt, report.at)} 前` : "",
      ];
      lines.push(`· ${parts.filter(Boolean).join(" · ")}`);
    } else {
      const parts = [
        `[${sub.name}]`,
        `slots ${sub.slots}/${sub.targetSlots}`,
        sub.pausedSlots > 0 ? `paused ${sub.pausedSlots}` : "",
        `healthy ${sub.healthy}/${sub.total}`,
        `distinct egress ${sub.distinctAddresses}`,
        sub.expire ? (sub.expired ? `expired ${hourHand(sub.expire * 1000).slice(0, 10)}` : `expires ${hourHand(sub.expire * 1000).slice(0, 10)}`) : "",
        sub.traffic.total > 0
          ? `traffic ${Math.round((sub.traffic.total - sub.traffic.used) / 1024 ** 3)}/${Math.round(sub.traffic.total / 1024 ** 3)} GB`
          : "",
        sub.rotateMin > 0 ? `rotate ${sub.rotateMin}m` : "manual rotate",
        sub.lastRefreshedAt ? `refreshed ${formatAge(sub.lastRefreshedAt, report.at)} ago` : "",
      ];
      lines.push(`· ${parts.filter(Boolean).join(" · ")}`);
    }
  }

  if (report.subscriptions.length === 0) {
    lines.push(zh ? "· 没有已导入的 Clash 订阅" : "· no Clash subscription imported yet");
  }

  for (const account of report.accounts) {
    if (!account.cooling) continue;
    const text = zh ? cooldownTextZh({ coolingUntil: account.coolingUntil }, report.at) : cooldownText({ coolingUntil: account.coolingUntil }, report.at);
    lines.push(
      zh
        ? `· 429 ${account.accountName || account.scope}：累计 ${account.limitHits} 次，${text}`
        : `· 429 ${account.accountName || account.scope}: ${account.limitHits} time(s), ${text}`,
    );
  }

  for (const account of report.pausedAccounts ?? []) {
    const retryAt = formatWhen(account.nextRetryAt) || (zh ? "即将" : "soon");
    lines.push(
      zh
        ? `· 暂停 ${account.accountName || account.slotKey}：${account.lastError || "探活失败"}，下次重试 ${retryAt}`
        : `· paused ${account.accountName || account.slotKey}: ${account.lastError || "probe failed"}, next retry ${retryAt}`,
    );
  }

  for (const finding of report.findings) {
    const label = FINDING_LABELS[finding.code];
    if (!label) continue;
    lines.push(`· ${zh ? label.zh(finding) : label.en(finding)}`);
  }

  if (report.findings.length === 0) {
    lines.push(zh ? "✓ 未发现问题" : "✓ no problems found");
  }

  return lines.join("\n");
}

export { readHealth };
