// The dashboard served by the plugin's own loopback service. Unlike Magpie's
// plugin-page frame, this document may call the service's JSON API directly.
(() => {
  const $ = (id) => document.getElementById(id);
  const pad = (n) => String(n).padStart(2, "0");
  const q = new URLSearchParams(location.search);
  const zh = ["zh", "zh-TW"].includes(q.get("lang"));
  const say = (en, cn) => zh ? cn : en;
  try {
    const t = JSON.parse(q.get("theme") || "{}");
    const root = document.documentElement.style;
    if (t.dark) root.setProperty("color-scheme", "dark");
    for (const [from, to] of [["fg", "--fg"], ["fg-2", "--fg2"], ["muted", "--muted"], ["faint", "--faint"], ["line", "--line"], ["accent", "--accent"], ["font", "--font"]]) {
      if (t[from]) root.setProperty(to, String(t[from]));
    }
  } catch {}
  const PAGE_SIZE = 10;
  let timer = 0;
  let chartPoints = [];
  let chartSeries = [];
  let accountRows = [];
  let allAccountData = { accounts: [] };
  let proxyRows = [];
  let dim = "all";
  let tableMode = "node";
  let selectedKey = "";
  let currentUsage = null;
  let usageRequest = 0;
  let period = { range: "today" };
  const ranges = { today: say("Today", "今天"), "24h": say("24 hours", "24 小时"), "7d": say("7 days", "7 天"), "30d": say("30 days", "30 天"), all: say("All time", "全部"), custom: say("Custom", "自定义") };
  const storageKey = "zen-free-usage-range";
  let filteredRows = [];
  let page = 1;
  let logPage = 1;
  let logPages = 1;
  let logRequest = 0;
  let logSearchTimer = 0;

  function logActionText(action) {
    return ({ poll: say("Polling check", "轮询检查"), refresh: say("Refresh", "刷新订阅"), rotate: say("Rotate nodes", "轮转节点"), retry: say("Retry paused slots", "重试暂停槽位") })[action] || action;
  }

  function logStatusText(status) {
    return ({ success: say("Success", "成功"), warning: say("Warning", "注意"), error: say("Failed", "失败"), skipped: say("Skipped", "跳过") })[status] || status;
  }

  function logSummary(entry) {
    const c = entry.counts || {};
    const parts = [];
    if (entry.action === "poll" && c.checked !== undefined) {
      parts.push(say(`Checked ${c.checked} subscriptions`, `已检查 ${c.checked} 个订阅`));
      if (!c.refreshed && !c.rotated && !c.resumed && !c.retried && !c.failed && !c.skipped) parts.push(say("No operations due", "未到刷新、轮转或重试时间"));
      else {
        parts.push(say(`Refreshed ${c.refreshed || 0} · rotated ${c.rotated || 0} · resumed ${c.resumed || 0} · retry failures ${c.retried || 0}`, `刷新 ${c.refreshed || 0} · 轮转 ${c.rotated || 0} · 恢复槽位 ${c.resumed || 0} · 重试未通过 ${c.retried || 0}`));
        if (c.failed) parts.push(say(`${c.failed} failures`, `失败 ${c.failed}`));
        if (c.skipped) parts.push(say(`${c.skipped} subscriptions skipped`, `跳过 ${c.skipped} 个订阅`));
      }
    } else if (entry.action === "rotate" && c.rotated !== undefined) {
      parts.push(say(`${c.rotated} slots updated · ${c.healthyCount || 0} healthy nodes · ${c.paused || 0} paused slots`, `轮转 ${c.rotated} 个槽位 · 可用节点 ${c.healthyCount || 0} · 暂停槽位 ${c.paused || 0}`));
    } else if (entry.action === "refresh" && c.healthyCount !== undefined) {
      parts.push(say(`Healthy nodes ${c.healthyCount}/${c.probedCount ?? c.healthyCount}`, `可用节点 ${c.healthyCount}/${c.probedCount ?? c.healthyCount}`));
      if (c.distinctCount !== undefined) parts.push(say(`${c.distinctCount} distinct exits`, `独立出口 ${c.distinctCount}`));
      if (c.activeSlots !== undefined) parts.push(say(`${c.activeSlots} active · ${c.pausedSlots || 0} paused slots`, `活跃槽位 ${c.activeSlots} · 暂停 ${c.pausedSlots || 0}`));
    } else if (entry.action === "retry" && c.resumed !== undefined) {
      parts.push(say(`${c.resumed} slots resumed · ${c.retried || 0} retry failures`, `恢复 ${c.resumed} 个槽位 · 重试未通过 ${c.retried || 0}`));
    }
    if (c.removed) parts.push(say(`${c.removed} accounts removed`, `裁剪 ${c.removed} 个账号`));
    if (entry.message) parts.push(entry.message);
    return parts.join("；") || "—";
  }

  function logChangeText(change) {
    const parts = [`#${pad(change.slotIndex)} ${change.accountName || ""}`, `${change.fromNode || say("New", "新增")} → ${change.toNode || say("Removed", "移除")}`];
    if (change.fromExitIp !== change.toExitIp && (change.fromExitIp || change.toExitIp)) parts.push(`${say("Exit", "出口")} ${change.fromExitIp || "—"} → ${change.toExitIp || "—"}`);
    const status = (value) => value === "paused" ? say("paused", "暂停") : value === "active" ? say("active", "可用") : "—";
    if (change.fromStatus !== change.toStatus) parts.push(`${status(change.fromStatus)} → ${status(change.toStatus)}`);
    return parts.join(" · ");
  }

  function renderLogs(data) {
    const expanded = new Set([...$("logs").querySelectorAll("details[open]")].map((el) => el.dataset.logId));
    const entries = Array.isArray(data.entries) ? data.entries : [];
    $("logs").replaceChildren(...entries.map((entry) => {
      const row = document.createElement("tr");
      const when = document.createElement("td");
      when.className = "when";
      const at = new Date(entry.at);
      when.textContent = `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
      when.title = at.toLocaleString();
      const sub = document.createElement("td");
      sub.className = "subscription";
      sub.textContent = entry.subscriptionName || say("All subscriptions", "全部订阅");
      const action = document.createElement("td");
      action.className = "operation";
      action.textContent = logActionText(entry.action);
      const meta = document.createElement("div");
      meta.className = "meta";
      meta.textContent = `${entry.trigger === "auto" ? say("Automatic", "自动") : say("Manual", "手动")} · ${entry.durationMs || 0}ms`;
      action.append(meta);
      const result = document.createElement("td");
      result.className = "result";
      const badge = document.createElement("span");
      badge.className = `log-status ${entry.status}`;
      badge.textContent = logStatusText(entry.status);
      result.append(badge);
      const detail = document.createElement("td");
      detail.className = "detail";
      const message = document.createElement("div");
      message.textContent = logSummary(entry);
      detail.append(message);
      if (entry.changes?.length) {
        const changes = document.createElement("details");
        changes.className = "log-changes";
        changes.dataset.logId = entry.id;
        changes.open = expanded.has(entry.id);
        const summary = document.createElement("summary");
        summary.textContent = say(`${entry.changes.length} node / slot changes`, `节点 / 槽位变更 ${entry.changes.length} 项`);
        const list = document.createElement("ul");
        for (const change of entry.changes) {
          const item = document.createElement("li");
          item.textContent = logChangeText(change);
          list.append(item);
        }
        changes.append(summary, list);
        detail.append(changes);
      }
      row.append(when, sub, action, result, detail);
      return row;
    }));
    if (!entries.length) {
      const row = document.createElement("tr");
      const empty = document.createElement("td");
      empty.className = "empty";
      empty.colSpan = 5;
      empty.textContent = data.allTotal
        ? say("No logs match these filters", "没有符合筛选条件的日志")
        : say("No subscription polling logs in the last 24 hours. Scheduled checks and manual refreshes or rotations will appear here.", "最近 24 小时暂无订阅轮询日志；定时检查或手动刷新、轮转后会显示。");
      row.append(empty);
      $("logs").append(row);
    }
    logPage = data.page || 1;
    logPages = data.pages || 1;
    $("logsMeta").textContent = say(`Last 24 hours · ${data.total || 0} logs`, `最近 24 小时 · ${data.total || 0} 条日志`);
    $("logsPageInfo").textContent = say(`Page ${logPage} of ${logPages}`, `第 ${logPage} / ${logPages} 页`);
    $("logsPrev").disabled = logPage <= 1;
    $("logsNext").disabled = logPage >= logPages;
    $("logsState").textContent = say("Only the last 24 hours are retained. Refreshes every 5 seconds.", "日志仅保留最近 24 小时，每 5 秒自动刷新。");
  }

  async function refreshLogs() {
    const request = ++logRequest;
    const params = new URLSearchParams({ page: String(logPage), pageSize: String(PAGE_SIZE) });
    for (const [key, id] of [["action", "logAction"], ["status", "logStatus"], ["q", "logSearch"]]) {
      const value = $(id).value.trim();
      if (value) params.set(key, value);
    }
    try {
      const data = await api(`api/subscription-logs?${params}`);
      if (request === logRequest) renderLogs(data);
    } catch (error) {
      if (request === logRequest) $("logsState").textContent = `${say("Couldn't read logs", "读取日志失败")}: ${error.message}`;
    }
  }

  function fmt(n) {
    const v = Math.max(0, Number(n) || 0);
    if (!v) return "0M";
    const m = v / 1e6;
    if (m < 0.001) return "<0.001M";
    const d = m < 1 ? 3 : m < 10 ? 2 : m < 100 ? 1 : 0;
    const s = m.toFixed(d);
    return `${d ? s.replace(/\.?0+$/, "") : s}M`;
  }

  function fmtRequests(n) {
    const v = Math.max(0, Number(n) || 0);
    if (v < 1000) return String(v);
    if (v < 1000000) return `${(v / 1000).toFixed(v < 10000 ? 1 : 0).replace(/\.0$/, "")}K`;
    return `${(v / 1000000).toFixed(1).replace(/\.0$/, "")}M`;
  }

  async function api(path, init = {}) {
    const r = await fetch(path, init);
    const type = r.headers.get("content-type") || "";
    const body = type.includes("json") ? await r.json() : await r.text();
    if (!r.ok) throw new Error(body?.error || body || `HTTP ${r.status}`);
    return body;
  }

  const SVGNS = "http://www.w3.org/2000/svg";
  function svgEl(name, attrs = {}) {
    const node = document.createElementNS(SVGNS, name);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
  }

  function smoothPath(points) {
    if (!points.length) return "";
    let d = `M ${points[0].x} ${points[0].y}`;
    for (let i = 0; i < points.length - 1; i++) {
      const p0 = points[i - 1] || points[i];
      const p1 = points[i];
      const p2 = points[i + 1];
      const p3 = points[i + 2] || p2;
      const c1x = p1.x + (p2.x - p0.x) / 6;
      const c1y = Math.max(8, Math.min(172, p1.y + (p2.y - p0.y) / 6));
      const c2x = p2.x - (p3.x - p1.x) / 6;
      const c2y = Math.max(8, Math.min(172, p2.y - (p3.y - p1.y) / 6));
      d += ` C ${c1x} ${c1y}, ${c2x} ${c2y}, ${p2.x} ${p2.y}`;
    }
    return d;
  }

  function showChartPoint(index) {
    $("chart").dataset.index = index;
    const p = chartPoints[index];
    if (!p) return;
    const tooltip = $("chartTooltip");
    const head = document.createElement("div");
    head.className = "chart-tooltip-head";
    head.textContent = currentUsage.labels[index];
    tooltip.replaceChildren(head);
    let total = 0;
    for (const series of chartSeries) {
      const value = Number(series.values[p.hour]) || 0;
      if (!value) continue;
      total += value;
      const row = document.createElement("div");
      row.className = "chart-tooltip-row";
      const dot = document.createElement("span");
      dot.className = "chart-tooltip-dot";
      dot.style.background = series.color;
      const label = document.createElement("span");
      label.textContent = series.name;
      const amount = document.createElement("span");
      amount.className = "value";
      amount.textContent = fmt(value);
      row.append(dot, label, amount);
      tooltip.append(row);
    }
    const summary = document.createElement("div");
    summary.className = "chart-tooltip-total";
    const summaryLabel = document.createElement("span");
    summaryLabel.textContent = say("Total", "合计");
    const summaryValue = document.createElement("span");
    summaryValue.className = "value";
    summaryValue.textContent = `${fmt(total)} · ${fmtRequests((currentUsage?.requests || [])[p.hour] || 0)} ${say("requests", "个请求")}`;
    summary.append(summaryLabel, summaryValue);
    tooltip.append(summary);
    const width = $("chartWrap").clientWidth;
    const half = tooltip.offsetWidth / 2;
    tooltip.style.left = `${Math.max(half, Math.min(width - half, p.x * width / 1000))}px`;
    tooltip.style.top = `${tooltip.offsetHeight * 1.08}px`;
    tooltip.classList.add("on");
    const guide = $("chartGuide");
    guide.setAttribute("x1", p.x);
    guide.setAttribute("x2", p.x);
    guide.classList.add("on");
    for (const series of chartSeries) {
      const point = series.points[index];
      const dot = $(series.dotId);
      dot.classList.toggle("on", !!series.values[index]);
      if (!series.values[index]) continue;
      dot.setAttribute("cx", point.x);
      dot.setAttribute("cy", point.y);
    }
    $("chartTip").textContent = `${head.textContent} · ${summaryValue.textContent}`;
  }

  function bindChartHover() {
    const svg = $("chart");
    svg.onpointermove = (event) => {
      if (!chartPoints.length) return;
      const box = svg.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (event.clientX - box.left) / box.width));
      showChartPoint(Math.round(ratio * (chartPoints.length - 1)));
    };
    svg.onpointerleave = () => {
      $("chartTooltip").classList.remove("on");
      $("chartGuide").classList.remove("on");
      for (const series of chartSeries) $(series.dotId)?.classList.remove("on");
      $("chartTip").textContent = say("Hover for model usage", "悬浮查看各模型用量与请求数");
    };
  }

  function draw(d = {}) {
    const hours = d.hours;
    const position = (index) => index * 1000 / (hours.length - 1);
    const colors = ["#36d399", "#9f83ff", "#f472b6", "#38bdf8", "#fbbf24", "#a78bfa"];
    const sourceSeries = Array.isArray(d.models) && d.models.length
      ? d.models.map((s) => ({ name: s.name || say("Unknown model", "未知模型"), values: s.hours }))
      : [{ name: say("Total", "合计"), values: hours }];
    const peak = sourceSeries.reduce((max, series) => Math.max(max, ...series.values), 1);
    chartPoints = hours.map((value, hour) => ({ hour, x: position(hour) }));
    chartSeries = sourceSeries.map((s, index) => {
      const values = s.values;
      const points = values.map((value, index) => ({ x: position(index), y: 172 - (value / peak) * 160 }));
      return { ...s, values, points, color: colors[index % colors.length], dotId: `chartDot${index}` };
    });
    const svg = $("chart");
    const parts = [];
    for (const y of [12, 68, 124, 180]) {
      parts.push(svgEl("line", { x1: 0, x2: 1000, y1: y, y2: y, class: "chart-grid" }));
    }
    for (const series of chartSeries) {
      const path = smoothPath(series.points);
      const area = path ? `${path} L 1000 180 L 0 180 Z` : "";
      parts.push(svgEl("path", { d: area, class: "chart-area", fill: series.color }));
      parts.push(svgEl("path", { d: path, class: "chart-line", stroke: series.color }));
      parts.push(svgEl("circle", { id: series.dotId, cx: 0, cy: 0, r: 4, class: "chart-dot", fill: series.color }));
    }
    parts.push(svgEl("line", { id: "chartGuide", x1: 0, x2: 0, y1: 8, y2: 180, class: "chart-guide" }));
    svg.replaceChildren(...parts);
    svg.setAttribute("aria-label", say("Token usage", "Token 用量趋势"));
    bindChartHover();
    const ticks = Math.min(hours.length, svg.clientWidth < 480 ? 4 : 7);
    $("axis").replaceChildren(...Array.from({ length: ticks }, (_, tick) => {
      const s = document.createElement("span");
      const label = d.labels[Math.round(tick * (hours.length - 1) / (ticks - 1))];
      s.textContent = label.length === 7 ? label : label.slice(-5);
      return s;
    }));
    $("day").textContent = d.day || "";
    $("total").textContent = fmt(d.total ?? hours.reduce((a, b) => a + b, 0));
    $("unit").textContent = `Token · ${d.requests.reduce((sum, count) => sum + count, 0).toLocaleString()} ${say("requests", "个请求")}`;
    if ($("chartTooltip").classList.contains("on")) showChartPoint(Math.min(hours.length - 1, Number(svg.dataset.index || 0)));
    else svg.onpointerleave();
  }

  function renderAccountPage() {
    const pages = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
    page = Math.min(page, pages);
    const start = (page - 1) * PAGE_SIZE;
    const shown = filteredRows.slice(start, start + PAGE_SIZE);
    const showAccounts = filteredRows.some((g) => g.users.length > 1);
    const table = $("accounts").closest("table");
    table.classList.toggle("no-accounts", !showAccounts);
    $("colAccounts").style.display = showAccounts ? "" : "none";
    $("thAccounts").style.display = showAccounts ? "" : "none";
    $("accounts").replaceChildren(...shown.map((a) => {
      const tr = document.createElement("tr");
      const primary = document.createElement("td");
      primary.className = "primary";
      primary.textContent = a.primary || "—";
      primary.title = primary.textContent;
      const secondary = document.createElement("td");
      secondary.className = "dim";
      secondary.textContent = a.secondary || "—";
      secondary.title = secondary.textContent;
      const mid = document.createElement("td");
      mid.className = "num";
      mid.textContent = fmt(a.today);
      const status = document.createElement("td");
      status.className = `status acct-status ${a.status || ""}`;
      status.textContent = a.detail || "";
      status.title = status.textContent;
      const accounts = document.createElement("td");
      accounts.className = "accounts";
      accounts.textContent = a.users.join("、") || `— (${a.count})`;
      accounts.title = accounts.textContent;
      const act = document.createElement("td");
      act.className = "act";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "acct-refresh";
      btn.disabled = !a.liveUsers.length;
      btn.textContent = "↻";
      btn.title = say("Refresh these accounts", "刷新该节点下的账号");
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          for (const user of a.liveUsers) {
            const r = await api(`api/refresh?user=${encodeURIComponent(user)}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
            if (r.error) throw new Error(r.error);
          }
          await Promise.all([refreshAccounts(), refresh()]);
        } catch (error) {
          $("status").textContent = error.message;
        } finally {
          btn.disabled = false;
        }
      };
      act.append(btn);
      tr.append(primary, secondary, mid, status, ...(showAccounts ? [accounts] : []), act);
      return tr;
    }));
    const numbers = [];
    for (let i = 1; i <= pages; i++) {
      if (pages <= 7 || i === 1 || i === pages || Math.abs(i - page) <= 1) numbers.push(i);
      else if (numbers.at(-1) !== "…") numbers.push("…");
    }
    $("pageNumbers").replaceChildren(...numbers.map((n) => {
      if (n === "…") {
        const s = document.createElement("span");
        s.className = "page-ellipsis";
        s.textContent = "…";
        return s;
      }
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = String(n);
      b.className = n === page ? "active" : "";
      b.setAttribute("aria-label", say(`Page ${n}`, `第 ${n} 页`));
      b.onclick = () => { page = n; renderAccountPage(); };
      return b;
    }));
    $("pageInfo").textContent = say(`Page ${page} of ${pages}`, `第 ${page} / ${pages} 页`);
    $("prevPage").disabled = page <= 1;
    $("nextPage").disabled = page >= pages;
    const totalGroups = groupAccountRows().length;
    $("acctFound").textContent = filteredRows.length === totalGroups
      ? say(`${totalGroups} groups`, `${totalGroups} 个分组`)
      : say(`${filteredRows.length} of ${totalGroups}`, `${filteredRows.length} / ${totalGroups}`);
  }

  function groupAccountRows() {
    const byExit = tableMode === "exit";
    const groups = new Map();
    for (const a of accountRows) {
      const primary = String((byExit ? a.exitIp : a.proxy) || (byExit ? "未知出口" : "未知节点"));
      const secondary = String((byExit ? a.proxy : a.exitIp) || "—");
      let g = groups.get(primary);
      if (!g) {
        g = { primary, secondary, others: new Set(), today: 0, status: a.status, detail: a.detail || "", users: [], liveUsers: [], count: 0 };
        groups.set(primary, g);
      }
      g.today += Number(a.today) || 0;
      g.others.add(secondary);
      g.secondary = [...g.others].join("、");
      g.count++;
      const name = a.user || a.name || "";
      if (name && !g.users.includes(name)) g.users.push(name);
      if (name && a.status !== "historical" && !g.liveUsers.includes(name)) g.liveUsers.push(name);
      const rank = { historical: 0, available: 1, cooling: 2, paused: 3 };
      if ((rank[a.status] || 0) > (rank[g.status] || 0)) {
        g.status = a.status || "available";
        g.detail = a.detail || "";
      }
    }
    return [...groups.values()].sort((a, b) => b.today - a.today || a.primary.localeCompare(b.primary));
  }

  function filterAccounts() {
    const term = String($("acctSearch").value || "").trim().toLowerCase();
    const rows = groupAccountRows();
    filteredRows = term
      ? rows.filter((a) => [a.primary, a.secondary, a.users.join(" "), a.detail, a.status].some((v) => String(v || "").toLowerCase().includes(term)))
      : rows;
    renderAccountPage();
  }

  function drawAccounts(d = {}) {
    accountRows = Array.isArray(d.accounts) ? d.accounts.slice() : [];
    const unitKey = tableMode === "exit" ? "exitIp" : "proxy";
    const units = new Set(accountRows.map((a) => a[unitKey]).filter(Boolean)).size;
    const unit = tableMode === "exit" ? (zh ? "出口" : "egress") : (zh ? "节点" : "nodes");
    $("accountCounts").textContent = zh
      ? `账号 ${d.total ?? accountRows.length} · ${unit} ${units} · 限流 ${d.cooling ?? 0} · 暂停 ${d.paused ?? 0} · 可用 ${d.available ?? 0}`
      : `${d.total ?? accountRows.length} accounts · ${units} ${unit} · ${d.cooling ?? 0} limited · ${d.paused ?? 0} paused · ${d.available ?? 0} available`;
    filterAccounts();
  }

  function applyAccountFilter() {
    if (!currentUsage) return;
    const live = new Map(allAccountData.accounts.map((account) => [account.user.toLowerCase(), account]));
    const rows = currentUsage.allocations.map((item) => {
      const account = live.get(item.user.toLowerCase());
      return { ...item, user: account?.user || item.user, today: item.total, status: account?.status || "historical", detail: account?.detail || say("Historical", "历史账号") };
    });
    if (currentUsage.dim === "all" && currentUsage.range === "today") {
      const used = new Set(rows.map((item) => item.user));
      for (const account of live.values()) if (!used.has(account.user)) rows.push({ ...account, proxy: account.node || account.proxy, today: 0 });
    }
    drawAccounts({ ...allAccountData, accounts: rows });
  }

  async function refreshAccounts() {
    try {
      allAccountData = await api(`api/accounts?lang=${zh ? "zh" : "en"}`);
      applyAccountFilter();
    } catch (error) {
      $("status").textContent = say("Couldn't read accounts", "读取账号失败") + `: ${error.message}`;
    }
  }

  function renderGroupPick(d) {
    const pick = $("groupPick");
    pick.hidden = dim === "all";
    if (dim === "all") return;
    const groups = Array.isArray(d.groups) ? d.groups : [];
    if (!groups.some((g) => g.key === selectedKey)) selectedKey = groups[0]?.key || "";
    pick.replaceChildren(...groups.map((g) => {
      const opt = document.createElement("option");
      opt.value = g.key;
      opt.textContent = `${g.key} · ${fmt(g.total)}`;
      return opt;
    }));
    pick.value = selectedKey;
  }

  function words() {
    document.title = $("title").textContent = say("Zen Usage Statistics", q.get("lang") === "zh-TW" ? "Zen用量統計" : "Zen用量统计");
    $("accountsTitle").textContent = tableMode === "exit"
      ? say("Egress usage", "出口用量")
      : say("Node usage", "节点用量");
    for (const b of $("tableModes").querySelectorAll("button")) {
      b.textContent = b.dataset.mode === "node" ? say("By node", "节点聚合") : say("By egress", "出口地址聚合");
      b.classList.toggle("active", b.dataset.mode === tableMode);
    }
    $("thPrimary").textContent = tableMode === "exit" ? say("Exit address", "出口 IP") : say("Proxy node", "代理节点");
    $("thSecondary").textContent = tableMode === "exit" ? say("Proxy node", "代理节点") : say("Exit address", "出口地址");
    $("thToday").textContent = "Token";
    $("thStatus").textContent = say("Current status", "当前状态");
    $("thAccounts").textContent = say("Accounts (carriers)", "账号（载体）");
    $("acctSearch").placeholder = say("Search node / exit / account / status…", "搜索节点 / 出口 / 账号 / 状态…");
    $("sub").textContent = say("OpenCode Zen Free · Local time", "OpenCode Zen Free · 按本地时间统计");
    $("chartTitle").textContent = say("Token usage", "Token 用量");
    $("note").textContent = say("Source: usage.jsonl. Missing historical bindings are grouped as unknown.", "数据来自 Magpie 的 usage.jsonl。缺少历史绑定的用量归入未知节点或未知出口。");
    $("sync").textContent = say("Sync Magpie proxies", "同步 Magpie 代理账号");
    $("doctor").textContent = say("Health report", "体检报告");
    $("syncTitle").textContent = say("Sync Magpie proxies", "同步 Magpie 代理账号");
    $("proxyDefault").textContent = say("Deduped only", "仅去重代理");
    $("proxyAll").textContent = say("Select all", "全选");
    $("proxyNone").textContent = say("Clear", "清空");
    $("syncCancel").textContent = say("Cancel", "取消");
    $("reportTitle").textContent = say("Health report", "体检报告");
    $("logsTitle").textContent = say("Subscription polling logs", "订阅轮询日志");
    $("logsMeta").textContent = say("Last 24 hours", "最近 24 小时");
    $("logsState").textContent = say("Only the last 24 hours are retained. Refreshes every 5 seconds.", "日志仅保留最近 24 小时，每 5 秒自动刷新。");
    $("logSearch").placeholder = say("Search subscription / node / failure reason…", "搜索订阅 / 节点 / 失败原因…");
    $("logSearch").setAttribute("aria-label", say("Search subscription polling logs", "搜索订阅轮询日志"));
    $("logAction").setAttribute("aria-label", say("Filter log operations", "筛选日志操作"));
    $("logStatus").setAttribute("aria-label", say("Filter log results", "筛选日志结果"));
    for (const option of $("logAction").options) option.textContent = option.value ? logActionText(option.value) : say("All operations", "全部操作");
    for (const option of $("logStatus").options) option.textContent = option.value ? logStatusText(option.value) : say("All results", "全部结果");
    $("logsRefresh").textContent = say("Refresh logs", "刷新日志");
    for (const [id, en, cn] of [["thLogTime", "Time", "时间"], ["thLogSub", "Subscription", "订阅"], ["thLogAction", "Operation", "操作"], ["thLogStatus", "Result", "结果"], ["thLogDetail", "Details", "详情"]]) $(id).textContent = say(en, cn);
    $("logsPrev").setAttribute("aria-label", say("Previous log page", "上一页日志"));
    $("logsNext").setAttribute("aria-label", say("Next log page", "下一页日志"));
    for (const b of $("dimTabs").querySelectorAll("button")) {
      b.textContent = b.dataset.dim === "all" ? say("All", "全部") : b.dataset.dim === "node" ? say("Proxy node", "代理节点") : say("Exit IP", "出口 IP");
    }
  }

  function choosePeriod(next) {
    period = next;
    page = 1;
    try { localStorage.setItem(storageKey, JSON.stringify(period)); } catch {}
    for (const button of $("ranges").children) {
      button.classList.toggle("active", button.dataset.range === period.range);
      button.setAttribute("aria-pressed", button.dataset.range === period.range);
    }
    $("dates").hidden = period.range !== "custom";
    $("usageState").textContent = say("Loading…", "加载中…");
    refresh();
  }

  function setupRanges() {
    const date = new Date();
    const today = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey));
      if (Object.hasOwn(ranges, saved?.range)) {
        if (saved.range !== "custom") period = { range: saved.range };
        else if (saved.from && saved.from <= saved.to && saved.to <= today) period = { range: "custom", from: saved.from, to: saved.to };
      }
    } catch {}
    for (const [range, text] of Object.entries(ranges)) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.range = range;
      button.textContent = text;
      button.onclick = () => {
        if (range === "custom") {
          $("dates").hidden = false;
          $("from").focus();
        } else choosePeriod({ range });
      };
      $("ranges").append(button);
    }
    for (const id of ["from", "to"]) {
      $(id).max = today;
      $(id).value = period[id] || today;
      $(id).setAttribute("aria-label", id === "from" ? say("From", "开始日期") : say("To", "结束日期"));
    }
    $("applyDates").textContent = say("Apply", "应用");
    $("dates").oninput = () => { $("to").min = $("from").value; };
    $("applyDates").onclick = () => {
      if (!$("from").reportValidity() || !$("to").reportValidity()) return;
      choosePeriod({ range: "custom", from: $("from").value, to: $("to").value });
    };
    $("dates").onkeydown = (event) => {
      if (event.key !== "Enter" || event.target.tagName !== "INPUT") return;
      event.preventDefault();
      $("applyDates").click();
    };
    choosePeriod(period);
  }

  async function refresh() {
    const request = ++usageRequest;
    try {
      const params = new URLSearchParams({ dim, ...period });
      if (selectedKey) params.set("key", selectedKey);
      const d = await api(`api/usage?${params}`);
      if (request !== usageRequest) return;
      const wanted = selectedKey;
      renderGroupPick(d);
      if (dim !== "all" && d.groups?.length && wanted !== selectedKey) return await refresh();
      currentUsage = d;
      $("usageState").textContent = d.allocations.length ? "" : say("No usage", "该时段暂无用量");
      draw(d);
      applyAccountFilter();
    } catch (error) {
      if (request === usageRequest) $("usageState").textContent = say("Couldn't read usage", "读取用量失败") + `: ${error.message}`;
    }
  }

  function stat(label, value) {
    const box = document.createElement("div");
    box.className = "stat";
    const b = document.createElement("b");
    b.textContent = String(value ?? 0);
    const s = document.createElement("span");
    s.textContent = label;
    box.append(b, s);
    return box;
  }

  function renderDoctor(r) {
    const t = r.totals || {};
    $("reportAt").textContent = r.at ? new Date(r.at).toLocaleString() : "";
    $("reportStats").replaceChildren(
      stat(say("Subscriptions", "订阅"), t.subscriptions),
      stat(say("Slots", "槽位"), t.slots),
      stat(say("Nodes", "可用节点"), t.healthyNodes),
      stat(say("Egress", "独立出口"), t.distinctAddresses),
      stat(say("Cooling", "冷却"), t.cooling),
      stat(say("Findings", "发现"), t.findings),
    );
    $("reportSubs").replaceChildren(...(r.subscriptions || []).map((s) => {
      const box = document.createElement("div");
      box.className = "report-sub";
      const name = document.createElement("b");
      name.textContent = s.name || s.id || "";
      const meta = document.createElement("div");
      meta.className = "meta";
      const gb = (n) => (Number(n) > 0 ? `${(Number(n) / 1e9).toFixed(1)} GB` : "—");
      const parts = [
        say(`Slots ${s.slots}/${s.targetSlots}`, `槽位 ${s.slots}/${s.targetSlots}`),
        say(`Nodes ${s.healthy}/${s.total}`, `可用节点 ${s.healthy}/${s.total}`),
        say(`Egress ${s.distinctAddresses}`, `独立出口 ${s.distinctAddresses}`),
        say(`Traffic ${gb(s.traffic?.used)}/${gb(s.traffic?.total)}`, `流量 ${gb(s.traffic?.used)}/${gb(s.traffic?.total)}`),
      ];
      if (s.expire) parts.push(`${say("Until", "到期")} ${new Date(s.expire * 1000).toISOString().slice(0, 10)}`);
      if (s.rotateMin) parts.push(`${say("Rotate", "轮转")} ${s.rotateMin}m`);
      meta.textContent = parts.join(" · ");
      box.append(name, meta);
      return box;
    }));
    const findings = Array.isArray(r.findings) ? r.findings : [];
    if (!findings.length) {
      const li = document.createElement("li");
      li.className = "ok";
      li.textContent = zh ? "✓ 未发现问题" : "✓ No problems found";
      $("reportFindings").replaceChildren(li);
    } else {
      $("reportFindings").replaceChildren(...findings.map((f) => {
        const li = document.createElement("li");
        li.className = f.level || "info";
        const badge = document.createElement("span");
        badge.className = "badge";
        badge.textContent = f.level === "error" ? (zh ? "错误" : "ERR") : f.level === "warn" ? (zh ? "注意" : "WARN") : (zh ? "提示" : "INFO");
        const text = document.createElement("span");
        text.textContent = f.text || f.code || "";
        li.append(badge, text);
        return li;
      }));
    }
    $("reportCard").hidden = false;
  }

  async function doctor() {
    const b = $("doctor");
    b.disabled = true;
    $("status").textContent = say("Reading local state…", "正在读取本地状态…");
    try {
      renderDoctor(await api(`api/doctor-json?lang=${zh ? "zh" : "en"}`));
      $("status").textContent = "";
    } catch (error) {
      $("status").textContent = error.message;
    } finally {
      b.disabled = false;
    }
  }

  function selectedProxyRefs() {
    return [...$("proxyList").querySelectorAll("input:checked")].map((x) => x.value);
  }

  function updateProxyCount() {
    const n = selectedProxyRefs().length;
    $("proxyCount").textContent = zh ? `已选 ${n} 个` : `${n} selected`;
    $("syncConfirm").textContent = zh ? `确认同步 ${n} 个代理` : `Sync ${n} proxies`;
    $("syncConfirm").disabled = n === 0;
  }

  function renderProxyList() {
    $("proxyList").replaceChildren(...proxyRows.map((p) => {
      const row = document.createElement("label");
      row.className = "proxy-row";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.value = p.ref;
      cb.checked = !!p.selected;
      cb.onchange = updateProxyCount;
      const name = document.createElement("span");
      name.className = "name";
      name.textContent = p.name + (p.isGroup ? ` (${p.memberCount})` : "") + (p.defaultSelected ? (zh ? " · 去重保留" : " · deduped") : "");
      name.title = name.textContent;
      const meta = document.createElement("span");
      meta.className = "meta";
      meta.textContent = [p.address, p.exitIp].filter(Boolean).join(" · ");
      row.append(cb, name, meta);
      return row;
    }));
    updateProxyCount();
  }

  function closeSyncModal() { $("syncModal").hidden = true; }

  async function sync() {
    $("status").textContent = "";
    $("syncModal").hidden = false;
    $("proxyList").replaceChildren();
    try {
      const d = await api(`api/proxies?lang=${zh ? "zh" : "en"}`);
      proxyRows = (d.proxies || []).map((p) => ({ ...p, selected: !!p.defaultSelected }));
      $("syncNote").textContent = d.label || (zh ? "默认仅勾选去重后的代理" : "Only deduplicated proxies are selected by default");
      renderProxyList();
    } catch (error) {
      $("status").textContent = error.message;
      closeSyncModal();
    }
  }

  async function confirmSync() {
    const refs = selectedProxyRefs();
    if (!refs.length) return;
    const b = $("syncConfirm");
    b.disabled = true;
    $("status").textContent = say("Syncing…", "正在同步…");
    try {
      const r = await api("api/sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ proxies: refs }),
      });
      $("status").textContent = r.message || r.error || "";
      closeSyncModal();
      await Promise.all([refresh(), refreshAccounts()]);
    } catch (error) {
      $("status").textContent = error.message;
    } finally {
      b.disabled = false;
      updateProxyCount();
    }
  }

  words();
  $("dimTabs").onclick = (event) => {
    const b = event.target.closest("button[data-dim]");
    if (!b || b.dataset.dim === dim) return;
    dim = b.dataset.dim;
    page = 1;
    selectedKey = "";
    if (dim === "node" || dim === "exit") tableMode = dim;
    for (const x of $("dimTabs").querySelectorAll("button")) x.classList.toggle("active", x === b);
    words();
    filterAccounts();
    refresh();
  };
  $("groupPick").onchange = (event) => { selectedKey = event.target.value; page = 1; refresh(); };
  $("tableModes").onclick = (event) => {
    const b = event.target.closest("button[data-mode]");
    if (!b || b.dataset.mode === tableMode) return;
    tableMode = b.dataset.mode;
    page = 1;
    words();
    filterAccounts();
  };
  $("acctSearch").oninput = () => { page = 1; filterAccounts(); };
  $("prevPage").onclick = () => { if (page > 1) { page--; renderAccountPage(); } };
  $("nextPage").onclick = () => { if (page * PAGE_SIZE < filteredRows.length) { page++; renderAccountPage(); } };
  $("sync").onclick = sync;
  $("doctor").onclick = doctor;
  $("syncClose").onclick = closeSyncModal;
  $("syncCancel").onclick = closeSyncModal;
  $("syncModal").onclick = (event) => { if (event.target === $("syncModal")) closeSyncModal(); };
  $("syncConfirm").onclick = confirmSync;
  $("proxyDefault").onclick = () => { proxyRows.forEach((p) => { p.selected = !!p.defaultSelected; }); renderProxyList(); };
  $("proxyAll").onclick = () => { proxyRows.forEach((p) => { p.selected = true; }); renderProxyList(); };
  $("proxyNone").onclick = () => { proxyRows.forEach((p) => { p.selected = false; }); renderProxyList(); };
  $("logsRefresh").onclick = async () => {
    $("logsRefresh").disabled = true;
    try { await refreshLogs(); } finally { $("logsRefresh").disabled = false; }
  };
  for (const id of ["logAction", "logStatus"]) $(id).onchange = () => { logPage = 1; refreshLogs(); };
  $("logSearch").oninput = () => {
    clearTimeout(logSearchTimer);
    logSearchTimer = setTimeout(() => { logPage = 1; refreshLogs(); }, 200);
  };
  $("logsPrev").onclick = () => { if (logPage > 1) { logPage--; refreshLogs(); } };
  $("logsNext").onclick = () => { if (logPage < logPages) { logPage++; refreshLogs(); } };
  function refreshPage() { refresh(); refreshAccounts(); refreshLogs(); }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { if (timer) { clearInterval(timer); timer = 0; } }
    else { refreshPage(); if (!timer) timer = setInterval(refreshPage, 5000); }
  });
  setupRanges();
  refreshAccounts();
  refreshLogs();
  timer = setInterval(refreshPage, 5000);
  if (q.get("action") === "sync") sync();
  else if (q.get("action") === "doctor") doctor();
})();
