// Ops page: live state of both servers, links to the hosted apps, and a fixed set of maintenance buttons.
// Every value goes into the page with textContent, never as HTML.
import {
  evaluate,
  containerLevel,
  isFinishedJob,
  siteLevel,
  formatBytes,
  formatDuration,
  formatAge,
  backupLevel,
  certLevel,
} from "./rules.js";
import { series, downsample, stats, uptime, formatUptime, siteNames, timeline, sparklineSvg, timelineSvg } from "./charts.js";
import { simulatorSection, simState, SIM_ACTIONS } from "./simulator.js"; // simulator controls (10.15)
import {
  VIEWS,
  parseView,
  viewFor,
  viewLabel,
  problemSection,
  problemsBySection,
  problemSignature,
  sectionOpen,
  toggledState,
  sitesSummary,
  containersSummary,
  databasesSummary,
  backupsSummary,
  dockerSummary,
  actionsSummary,
  serverSummary,
  tabLevels,
} from "./view.js";

const SERVERS = [
  { id: "A1", file: "status/a1.json" },
  { id: "A2", file: "status/a2.json" },
];
const HISTORY_FILE = "status/actions.json";
const ALERT_FILE = "status/alert-state.json";
const REFRESH_MS = 30000;
const LEVEL_TEXT = { ok: "All good", warn: "Take a look", bad: "Problem" };

// What each button does, in words shown before it runs.
const ACTIONS = {
  refresh: {
    label: "Refresh now",
    icon: "refresh",
    explain: (s) => `Collect fresh numbers from ${s} right now instead of waiting for the next minute.`,
  },
  "prune-build-cache": {
    label: "Clean build cache",
    icon: "broom",
    confirm: true,
    explain: (s) => `Removes build cache on ${s} that Docker is not using. Running apps are not affected.`,
  },
  "prune-build-cache-all": {
    label: "Deep clean",
    icon: "flame",
    confirm: true,
    danger: true,
    explain: (s) =>
      `Removes ALL build cache on ${s}. Apps keep running, but the next deploy builds from scratch and takes longer.`,
  },
  "prune-images": {
    label: "Remove unused images",
    icon: "layers",
    confirm: true,
    explain: (s) =>
      `Removes image layers without a name on ${s} (left over from old builds). Tagged images, including the rollback backups, stay.`,
  },
  "test-alert": {
    label: "Send test alert",
    icon: "bell",
    explain: () => "Sends one test message to your Telegram chat.",
  },
  "backup-now": {
    label: "Back up now",
    icon: "database",
    confirm: true,
    explain: (s) =>
      `Dumps every configured database on ${s} (pg_dump), checks each dump with pg_restore --list and keeps the newest 3. Takes a few minutes; apps keep running.`,
  },
  restart: {
    label: "Restart",
    icon: "restart",
    confirm: true,
    danger: true,
    explain: (s, t) => `Restarts ${t} on ${s}. It is unavailable for a few seconds and requests in flight may fail.`,
  },
};
Object.assign(ACTIONS, SIM_ACTIONS); // simulator controls (10.15)

const ICONS = {
  refresh: "M20 11a8 8 0 0 0-14.9-4M4 4v4h4M4 13a8 8 0 0 0 14.9 4M20 20v-4h-4",
  broom: "M14 4l6 6M12 6l6 6-7 7H5v-6z M8 13l3 3",
  flame: "M12 3c1 4 5 5 5 10a5 5 0 0 1-10 0c0-3 2-4 2-7 1.5 1 2.5 2 3 3 .5-2 0-4 0-6z",
  layers: "M12 3l9 5-9 5-9-5zM3 13l9 5 9-5",
  restart: "M4 12a8 8 0 1 0 3-6.2M4 4v4h4",
  external: "M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5",
  server: "M4 4h16v6H4zM4 14h16v6H4zM8 7h.01M8 17h.01",
  check: "M5 12l5 5 9-10",
  alert: "M12 8v5M12 16h.01M10.3 3.9L2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z",
  clock: "M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z",
  database: "M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3zM4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3",
  bell: "M6 8a6 6 0 0 1 12 0c0 7 3 8 3 8H3s3-1 3-8M10 20a2 2 0 0 0 4 0",
  logs: "M6 3h9l4 4v14H6zM15 3v4h4M9 11h7M9 15h7M9 19h4",
  chevron: "M9 6l6 6-6 6",
  expand: "M7 10l5 5 5-5M7 4l5 5 5-5",
  collapse: "M7 14l5-5 5 5M7 20l5-5 5 5",
};

function icon(name, cls = "icon") {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", cls);
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(NS, "path");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return svg;
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    node.append(c instanceof Node ? c : String(c));
  }
  return node;
}

const dot = (level) => el("span", { class: `dot ${level}`, "aria-hidden": "true" });

function bar(pct, level) {
  const fill = el("div", { class: `fill ${level}` });
  fill.style.width = `${Math.min(100, Math.max(0, pct))}%`;
  return el("div", { class: "bar" }, fill);
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

// ---------- state ----------

const state = { statuses: [null, null], history: [], alerts: null, running: null, nowMs: Date.now() };

// ---------- actions ----------

const dialog = () => document.getElementById("confirm");

function askConfirm(action, server, target) {
  const spec = ACTIONS[action];
  const d = dialog();
  document.getElementById("confirm-title").textContent = target ? `${spec.label} ${target}?` : `${spec.label} on ${server}?`;
  document.getElementById("confirm-text").textContent = spec.explain(server, target);
  const ok = document.getElementById("confirm-ok");
  ok.className = spec.danger ? "btn danger" : "btn primary";
  ok.textContent = target ? `Yes, restart` : `Yes, ${spec.label.toLowerCase()}`;
  return new Promise((resolve) => {
    const done = (value) => {
      d.removeEventListener("close", onClose);
      resolve(value);
    };
    const onClose = () => done(d.returnValue === "ok");
    d.addEventListener("close", onClose);
    d.returnValue = "";
    d.showModal();
  });
}

let toastTimer = null;
function toast(ok, title, detail) {
  const t = document.getElementById("toast");
  t.className = `toast show ${ok ? "ok" : "bad"}`;
  t.replaceChildren(icon(ok ? "check" : "alert"), el("div", {}, el("strong", {}, title), detail ? el("div", { class: "small" }, detail) : null));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = "toast"), 6000);
}

async function runAction(server, action, target = null, value = undefined) {
  if (state.running) return;
  const spec = ACTIONS[action];
  if (spec.confirm && !(await askConfirm(action, server, target))) return;
  const fk = `act:${server}:${action}:${target || ""}`;
  state.running = { server, action, target, value, label: target ? `${spec.label} ${target}` : spec.label, startedAt: Date.now() };
  render();
  let ok = false;
  let message = "";
  try {
    const res = await fetch("api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Ops-Request": "1" },
      body: JSON.stringify(value === undefined ? { server, action, target } : { server, action, target, value }),
    });
    if (res.status === 401) {
      state.running = null;
      toLogin();
      return;
    }
    const data = await res.json().catch(() => ({ ok: false, message: `HTTP ${res.status}` }));
    ok = Boolean(data.ok);
    message = data.message || `HTTP ${res.status}`;
    if (data.ms != null) message += ` -- ${(data.ms / 1000).toFixed(1)} s`;
  } catch (e) {
    message = "Could not reach the agent";
  }
  state.running = null;
  toast(ok, `${server}: ${target ? `${spec.label} ${target}` : spec.label}`, message);
  await refresh();
  // the buttons were disabled while it ran, so focus fell to the page: give it back to the button that started it
  if (document.activeElement === document.body && !document.querySelector("dialog[open]")) focusKey(fk);
}

function actionButton(server, action, { compact = false, target = null } = {}) {
  const spec = ACTIONS[action];
  const r = state.running;
  const mine = r && r.server === server && r.action === action && r.target === target;
  const btn = el(
    "button",
    {
      type: "button",
      class: `${compact ? "icon-btn" : "chip-btn"}${spec.danger ? " danger" : ""}${mine ? " spinning" : ""}`,
      disabled: r ? true : null,
      title: target ? `${spec.label} ${target}` : spec.explain(server),
      "aria-label": target ? `${spec.label} ${target}` : spec.label,
      "data-fk": `act:${server}:${action}:${target || ""}`,
      onclick: () => runAction(server, action, target),
    },
    icon(spec.icon),
    compact ? null : el("span", {}, mine ? "Working..." : spec.label),
  );
  return btn;
}

// ---------- container logs ----------
// The logs icon next to a restart icon (same allow list). Read-only: it does not use state.running, so it works
// while another action runs. The agent redacts the lines; they go into the page with textContent only and are
// dropped from the page when the dialog closes.

const logs = {
  dialog: document.getElementById("logs"),
  title: document.getElementById("logs-title"),
  meta: document.getElementById("logs-meta"),
  text: document.getElementById("logs-text"),
  copy: document.getElementById("logs-copy"),
  refresh: document.getElementById("logs-refresh"),
  server: null,
  target: null,
  seq: 0,
};

function logsButton(server, name) {
  return el("button", { type: "button", class: "icon-btn", title: `Logs of ${name}`, "aria-label": `Logs of ${name}`, "data-fk": `logs:${server}:${name}`, onclick: () => openLogs(server, name) }, icon("logs"));
}

function openLogs(server, target) {
  logs.server = server;
  logs.target = target;
  logs.title.textContent = `${target} on ${server}`;
  logs.text.textContent = "";
  logs.copy.disabled = true;
  logs.dialog.showModal();
  loadLogs();
}

async function loadLogs() {
  const seq = ++logs.seq;
  logs.refresh.disabled = true;
  logs.meta.className = "muted small";
  logs.meta.textContent = "Loading...";
  let ok = false;
  let message = "";
  let output = "";
  try {
    const res = await fetch("api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Ops-Request": "1" },
      body: JSON.stringify({ server: logs.server, action: "logs", target: logs.target }),
    });
    if (res.status === 401) {
      toLogin();
      return;
    }
    const data = await res.json().catch(() => ({ ok: false, message: `HTTP ${res.status}` }));
    ok = Boolean(data.ok);
    message = data.message || `HTTP ${res.status}`;
    output = typeof data.output === "string" ? data.output : "";
  } catch {
    message = "Could not reach the agent";
  }
  if (seq !== logs.seq) return; // closed, or a newer load started
  logs.text.textContent = output || (ok ? "(no log lines)" : "");
  logs.meta.className = ok ? "muted small" : "small logs-fail";
  logs.meta.textContent = `${ok ? message : `Failed: ${message}`} -- ${new Date().toLocaleTimeString()}`;
  logs.refresh.disabled = false;
  logs.copy.disabled = !output;
  logs.text.scrollTop = logs.text.scrollHeight; // newest lines are at the bottom
}

logs.refresh.addEventListener("click", loadLogs);
document.getElementById("logs-close").addEventListener("click", () => logs.dialog.close());
logs.dialog.addEventListener("close", () => {
  logs.seq += 1; // an answer still on its way is dropped
  logs.text.textContent = "";
  logs.refresh.disabled = false;
});
logs.copy.addEventListener("click", async () => {
  const text = logs.text.textContent;
  let copied = false;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch {
    // older browsers: select the box and use the legacy copy command
    const range = document.createRange();
    range.selectNodeContents(logs.text);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    copied = document.execCommand("copy");
  }
  logs.copy.textContent = copied ? "Copied" : "Select and copy";
  setTimeout(() => (logs.copy.textContent = "Copy"), 2000);
});

// ---------- history ----------
// "Last 24 hours" in each server card: sparklines (memory, load, disk) and site uptime with a timeline bar, from
// status/history-<server>.json (history.py, A1). A missing file hides the block. The file changes once a minute,
// so it is read at most once a minute (the page itself re-reads every 30 s).

const TREND_FILES = { A1: "status/history-a1.json", A2: "status/history-a2.json" };
const TREND_RELOAD_MS = 60000;
const trends = { data: {}, loadedAt: 0 };

async function loadTrends() {
  if (Date.now() - trends.loadedAt < TREND_RELOAD_MS) return;
  trends.loadedAt = Date.now();
  const ids = Object.keys(TREND_FILES);
  const files = await Promise.all(ids.map((id) => load(TREND_FILES[id])));
  ids.forEach((id, i) => {
    const h = files[i];
    trends.data[id] = h && h.schema === 1 && Array.isArray(h.samples) && h.samples.length ? h : null;
  });
}

function trendWindow(h) {
  const to = state.nowMs / 1000;
  return { from: to - (h.keep_hours || 24) * 3600, to };
}

function uptimeLevel(pct) {
  return pct == null ? "none" : pct >= 99.9 ? "ok" : pct >= 99 ? "warn" : "bad";
}

function trendChart(label, points, opts, fmt) {
  const inWindow = points.filter((p) => p.t >= opts.from && p.t <= opts.to);
  const s = stats(inWindow);
  const yMax = opts.yMax ?? Math.max(1, (s.max || 0) * 1.2);
  return el(
    "div",
    { class: "trend" },
    el("div", { class: "trend-head" }, el("span", { class: "trend-label" }, label), el("span", { class: "trend-now" }, s.last == null ? "--" : fmt(s.last))),
    inWindow.length ? sparklineSvg(downsample(inWindow, opts.from, opts.to), { ...opts, yMax }) : el("div", { class: "trend-empty" }, "no data"),
    el("div", { class: "trend-foot" }, el("span", {}, s.min == null ? "" : `min ${fmt(s.min)}`), el("span", {}, s.max == null ? "" : `max ${fmt(s.max)}`)),
  );
}

function trendBlock(id) {
  const h = trends.data[id];
  if (!h) return null;
  const { from, to } = trendWindow(h);
  const st = state.statuses[SERVERS.findIndex((s) => s.id === id)];
  const cpus = st?.cpus || 1;
  const pct = (v) => `${Math.round(v)}%`;
  const charts = el(
    "div",
    { class: "trends" },
    trendChart("Memory used", series(h.samples, "mem"), { from, to, yMax: 100, warnAt: 90 }, pct),
    trendChart("Load (5 min)", series(h.samples, "load"), { from, to, warnAt: cpus * 2 }, (v) => v.toFixed(2)),
    trendChart("Disk used", series(h.samples, "disk"), { from, to, yMax: 100, warnAt: 80 }, pct),
  );
  // the sites this server checks now (a removed site drops out); without a current status, what the history has
  const names = st?.sites?.length ? st.sites.map((s) => s.name) : siteNames(h.samples);
  const rows = names.map((name) => {
    const u = uptime(h.samples, name, from, to);
    const lvl = uptimeLevel(u.pct);
    const known = u.up + u.down;
    const partial = u.pct != null && u.noData > 60 ? `${formatDuration(known * 60)} of data` : null;
    const down = u.down ? `${u.down} min down` : null;
    return el(
      "li",
      {},
      el(
        "div",
        { class: "uptime-head" },
        el("span", { class: "grow" }, name),
        el("span", { class: "muted small" }, [down, partial].filter(Boolean).join(" -- ")),
        el("span", { class: `uptime-pct ${lvl}` }, u.pct == null ? "no data" : `${formatUptime(u.pct)} up`),
      ),
      timelineSvg(timeline(h.samples, name, from, to)),
    );
  });
  return el(
    "section",
    { class: "block trend-block" },
    el("h3", {}, "Last 24 hours"),
    charts,
    rows.length ? el("ul", { class: "uptime-list" }, rows) : null,
    rows.length ? el("div", { class: "uptime-axis" }, el("span", {}, "24 h ago"), el("span", {}, "12 h"), el("span", {}, "now")) : null,
  );
}

// "99.9% 24h" under a live app tile; null (nothing shown) without history for that server.
function trendUptimeTag(server, name) {
  const h = trends.data[server];
  if (!h) return null;
  const { from, to } = trendWindow(h);
  const u = uptime(h.samples, name, from, to);
  if (u.pct == null) return null;
  return el("span", { class: `uptime-pct ${uptimeLevel(u.pct)}`, title: "Uptime, last 24 hours" }, `${formatUptime(u.pct)} 24h`);
}

// ---------- rendering ----------

function hero() {
  const nowMs = state.nowMs;
  const verdicts = state.statuses.map((st) => evaluate(st, nowMs));
  const problems = verdicts.flatMap((v) => v.problems);
  const overall = verdicts.some((v) => v.level === "bad") ? "bad" : verdicts.some((v) => v.level === "warn") ? "warn" : "ok";
  const all = state.statuses.filter(Boolean);
  const containers = all.flatMap((s) => s.containers || []);
  const running = containers.filter((c) => c.state === "running").length;
  const sites = all.flatMap((s) => s.sites || []);
  const up = sites.filter((s) => siteLevel(s) !== "bad").length;
  const avgMs = sites.length ? Math.round(sites.reduce((a, s) => a + s.ms, 0) / sites.length) : 0;

  const headline =
    overall === "ok" ? "Everything is running" : overall === "warn" ? `${problems.length} thing${problems.length > 1 ? "s" : ""} to look at` : "Something needs attention";

  return el(
    "section",
    { class: `hero ${overall}` },
    el(
      "div",
      { class: "hero-main" },
      el("div", { class: "hero-icon" }, icon(overall === "ok" ? "check" : "alert")),
      el("div", {}, el("div", { class: "hero-title" }, headline), el("div", { class: "hero-sub" }, `2 Oracle servers -- ${state.updatedText || ""}`)),
    ),
    el(
      "div",
      { class: "hero-stats" },
      stat(`${running}`, "containers running"),
      stat(`${up}/${sites.length}`, "sites up"),
      stat(`${avgMs} ms`, "avg response"),
    ),
    el(
      "div",
      { class: "hero-chips" },
      SERVERS.map((s, i) => el("a", { href: `#${viewFor(s.id)}`, "data-fk": `chip:${s.id}`, class: `pill ${verdicts[i].level}` }, dot(verdicts[i].level), s.id, el("span", { class: "pill-sub" }, LEVEL_TEXT[verdicts[i].level]))),
    ),
  );
}

function stat(value, label) {
  return el("div", { class: "stat" }, el("div", { class: "stat-value" }, value), el("div", { class: "stat-label" }, label));
}

function alertsPanel() {
  const a = state.alerts;
  const on = a?.enabled;
  const err = a?.last_error;
  const open = a ? Object.values(a.active || {}).filter((r) => r.notified).length : 0;
  let text;
  if (!a) text = "Not running yet";
  else if (!on) text = "Off -- Telegram is not connected yet";
  else if (err) text = `Problem sending: ${err}`;
  else text = a.last_sent ? `On -- last message ${formatAge(state.nowMs - Date.parse(a.last_sent))}` : "On -- no alert sent yet";
  const lvl = !a || !on ? "warn" : err ? "bad" : "ok";
  return el(
    "section",
    { class: `alerts ${lvl}` },
    el("div", { class: "alerts-icon" }, icon("bell")),
    el(
      "div",
      { class: "grow" },
      el("div", { class: "alerts-title" }, "Telegram alerts"),
      el("div", { class: "muted small" }, text, open ? ` -- ${open} open problem${open > 1 ? "s" : ""} announced` : ""),
    ),
    on ? actionButton("A1", "test-alert", { compact: true }) : null,
  );
}

function appsSection() {
  const apps = [];
  state.statuses.forEach((st, i) => {
    for (const s of st?.sites || []) if (s.open) apps.push({ ...s, server: SERVERS[i].id });
  });
  if (!apps.length) return null;
  return el(
    "section",
    { class: "section" },
    el("div", { class: "section-head" }, el("h2", {}, "Live apps"), el("span", { class: "muted small" }, "Tap to open")),
    el(
      "div",
      { class: "apps" },
      apps.map((a) => {
        const lvl = siteLevel(a);
        return el(
          "a",
          { class: `app ${lvl}`, href: a.open, target: "_blank", rel: "noopener noreferrer", "data-fk": `app:${a.server}:${a.name}` },
          el("div", { class: "app-badge" }, a.name.slice(0, 1)),
          el(
            "div",
            { class: "app-body" },
            el("div", { class: "app-name" }, a.name, icon("external", "icon tiny")),
            el("div", { class: "app-about" }, a.about || ""),
            el("div", { class: "app-host" }, hostOf(a.open)),
          ),
          el("div", { class: "app-meta" }, dot(lvl), el("span", {}, lvl === "bad" ? "down" : `${a.ms} ms`), el("span", { class: "muted" }, a.server), trendUptimeTag(a.server, a.name)),
        );
      }),
    ),
  );
}

function metric(label, value, sub, pct, level) {
  return el(
    "div",
    { class: "metric" },
    el("div", { class: "metric-label" }, label),
    el("div", { class: "metric-value" }, value),
    sub ? el("div", { class: "metric-sub" }, sub) : null,
    pct != null ? bar(pct, level || "ok") : null,
  );
}

// ---------- sections ----------
// The long parts of a server view are <details> sections. Open/closed is remembered per server + section in
// localStorage; a section with a warn/bad problem opens by itself unless it was closed while showing exactly
// those problems (view.js sectionOpen). Each render rebuilds them with the same state, so the 30 s refresh does
// not change what is open.

const SECTION_STORE = "ops.sections";
const sectionStore = loadSectionStore();

function loadSectionStore() {
  try {
    const v = JSON.parse(localStorage.getItem(SECTION_STORE) || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

function saveSectionStore() {
  try {
    localStorage.setItem(SECTION_STORE, JSON.stringify(sectionStore));
  } catch {
    // private mode or full storage: the page still works, it just forgets
  }
}

function collapsible(serverId, id, title, summary, problems, ...body) {
  const key = `${serverId}:${id}`;
  const sig = problemSignature(problems);
  const open = sectionOpen(sectionStore[key], sig);
  const d = el(
    "details",
    { class: `sect ${summary.level}`, id: `sect-${serverId}-${id}`, "data-sect": key, "data-sig": sig, "data-rendered": open ? "1" : "0", open: open || null },
    el(
      "summary",
      { "data-fk": `sec:${key}` },
      icon("chevron", "icon chev"),
      el("span", { class: "sect-title" }, title),
      el("span", { class: "sect-sum" }, summary.level !== "ok" ? dot(summary.level) : null, summary.text),
    ),
    el("div", { class: "sect-body" }, ...body),
  );
  d.addEventListener("toggle", () => {
    const now = d.open ? "1" : "0";
    if (now === d.dataset.rendered) return; // the render set it, not the owner
    d.dataset.rendered = now;
    sectionStore[key] = toggledState(d.open, d.dataset.sig);
    saveSectionStore();
  });
  return d;
}

function setAllSections(serverId, open) {
  for (const d of document.querySelectorAll(`#panel-${viewFor(serverId)} details[data-sect]`)) {
    sectionStore[d.dataset.sect] = toggledState(open, d.dataset.sig);
    d.dataset.rendered = open ? "1" : "0";
    d.open = open;
  }
  saveSectionStore();
}

// Open one section, bring it into view and put the focus on its heading (problem links, #a1/containers).
function revealSection(serverId, id) {
  const key = `${serverId}:${id}`;
  sectionStore[key] = { open: true, dismissed: null };
  saveSectionStore();
  const d = document.getElementById(`sect-${serverId}-${id}`);
  if (!d) {
    router.pending = { serverId, id }; // not rendered yet (first load): done after the render
    return;
  }
  router.pending = null;
  d.dataset.rendered = "1";
  d.open = true;
  d.scrollIntoView({ block: "start" });
  d.querySelector("summary").focus({ preventScroll: true });
}

// ---------- server view ----------

function problemList(serverId, problems, asLinks) {
  if (!problems.length) return null;
  return el(
    "ul",
    { class: "problems" },
    problems.map((p) => {
      const sec = problemSection(p.key);
      const body = [dot(p.level), el("span", { class: "grow" }, p.text)];
      if (!sec && !asLinks) return el("li", { class: p.level }, body);
      const fk = `prob:${serverId}:${p.key}`;
      const hint = sec ? `Show ${sec}` : `Open ${serverId}`;
      const inner = asLinks
        ? el("a", { class: "problem-link", href: `#${viewFor(serverId)}${sec ? `/${sec}` : ""}`, "data-fk": fk, title: hint }, body, icon("chevron", "icon tiny"))
        : el("button", { type: "button", class: "problem-link", "data-fk": fk, title: hint, onclick: () => revealSection(serverId, sec) }, body, icon("chevron", "icon tiny"));
      return el("li", { class: `${p.level} linked` }, inner);
    }),
  );
}

function serverView(def, st) {
  const nowMs = state.nowMs;
  const verdict = evaluate(st, nowMs);
  const card = el("article", { class: `card ${verdict.level}` });

  card.append(
    el(
      "header",
      { class: "card-head" },
      el("div", { class: "card-title" }, el("div", { class: "server-icon" }, icon("server")), el("div", {}, el("h2", {}, def.id), el("div", { class: "muted small" }, st ? st.label : "no data yet"))),
      el("span", { class: `pill ${verdict.level}` }, dot(verdict.level), LEVEL_TEXT[verdict.level]),
    ),
  );
  if (st) {
    card.append(el("div", { class: "card-meta" }, icon("clock", "icon tiny"), `Report ${formatAge(nowMs - st.collected_at_ms)}`, el("span", { class: "sep" }), `Up ${formatDuration(st.uptime_s)}`));
  }
  const list = problemList(def.id, verdict.problems, false);
  if (list) card.append(list);
  if (!st) return card;

  const metrics = el("div", { class: "metrics" });
  if (st.memory) {
    const used = 100 - (st.memory.available_mb * 100) / st.memory.total_mb;
    metrics.append(metric("Memory", `${Math.round(used)}%`, `${(st.memory.available_mb / 1024).toFixed(1)} of ${(st.memory.total_mb / 1024).toFixed(1)} GB free`, used, used > 95 ? "bad" : used > 90 ? "warn" : "ok"));
  }
  if (st.disk) {
    const d = st.disk;
    metrics.append(metric("Disk", `${Math.round(d.used_pct)}%`, `${d.free_gb} of ${d.total_gb} GB free`, d.used_pct, d.used_pct >= 90 ? "bad" : d.used_pct >= 80 ? "warn" : "ok"));
  }
  if (st.load) {
    const pct = (st.load[1] / (st.cpus || 1)) * 50;
    metrics.append(metric("Load", `${st.load[1]}`, `${st.cpus} CPUs, 5 min avg`, pct, pct > 100 ? "warn" : "ok"));
  }
  const cache = (st.docker_df || []).find((r) => r.type === "Build Cache");
  if (cache) {
    const pct = (cache.size_bytes / 5e9) * 100;
    metrics.append(metric("Build cache", formatBytes(cache.size_bytes), `${formatBytes(cache.reclaimable_bytes)} can be freed now`, pct, pct >= 100 ? "warn" : "ok"));
  }
  card.append(metrics);
  const trend = trendBlock(def.id); // 24 h graphs: always visible
  if (trend) card.append(trend);

  const byKey = problemsBySection(verdict.problems);
  const sections = [];

  if (st.sites?.length) {
    sections.push(
      collapsible(
        def.id,
        "sites",
        "Sites",
        sitesSummary(st.sites),
        byKey.sites,
        el(
          "ul",
          { class: "rows" },
          st.sites.map((s) => {
            const lvl = siteLevel(s);
            const name = s.open ? el("a", { href: s.open, target: "_blank", rel: "noopener noreferrer", "data-fk": `site:${def.id}:${s.name}` }, s.name, icon("external", "icon tiny")) : s.name;
            return el("li", {}, dot(lvl), el("span", { class: "grow" }, name), certTag(s), el("span", { class: `code ${lvl}` }, s.status ?? "error"), el("span", { class: "num muted" }, `${s.ms} ms`));
          }),
        ),
      ),
    );
  }

  if (st.containers?.length) {
    const allow = new Set(st.actions?.restart || []);
    sections.push(
      collapsible(
        def.id,
        "containers",
        "Containers",
        containersSummary(st.containers, nowMs),
        byKey.containers,
        el(
          "ul",
          { class: "containers" },
          st.containers.map((c) => {
            const lvl = containerLevel(c, nowMs);
            const started = Date.parse(c.started_at || "");
            const up = c.state === "running" && !Number.isNaN(started) ? `up ${formatDuration(Math.round((nowMs - started) / 1000))}` : isFinishedJob(c) ? "finished job" : c.state;
            const facts = [up, c.mem_pct != null ? `mem ${c.mem_pct}%` : null, c.cpu_pct != null ? `cpu ${c.cpu_pct}%` : null].filter(Boolean).join(" -- ");
            return el(
              "li",
              { class: isFinishedJob(c) ? "job" : null },
              dot(lvl),
              el(
                "div",
                { class: "grow" },
                el("div", { class: "cname" }, c.name, c.health ? el("span", { class: `tag ${c.health === "healthy" ? "ok" : "warn"}` }, c.health) : null, c.restarts ? el("span", { class: "tag warn" }, `${c.restarts} restarts`) : null),
                el("div", { class: "cfacts", title: c.mem_usage || "" }, facts),
              ),
              allow.has(c.name) ? logsButton(def.id, c.name) : null,
              allow.has(c.name) ? actionButton(def.id, "restart", { compact: true, target: c.name }) : null,
            );
          }),
        ),
      ),
    );
  }

  if (st.databases?.length) {
    sections.push(
      collapsible(
        def.id,
        "databases",
        "Databases",
        databasesSummary(st.databases),
        [],
        el("ul", { class: "rows" }, st.databases.map((d) => el("li", {}, el("span", { class: "grow" }, d.name), el("span", { class: "muted small" }, d.container), el("span", { class: "num" }, formatBytes(d.bytes))))),
      ),
    );
  }

  if (st.backups) sections.push(collapsible(def.id, "backups", "Backups", backupsSummary(st.backups, nowMs), byKey.backups, ...backupsBody(def, st)));

  // simulator controls (10.15): Mirvo demo traffic on/off, speed, day schedule
  if (st.simulator) {
    const ss = simState(st.simulator);
    const speed = typeof st.simulator.rate === "number" ? ` -- speed ${st.simulator.rate}` : "";
    sections.push(
      collapsible(
        def.id,
        "simulator",
        "Simulator",
        { text: ss.text + speed, level: ss.level === "bad" ? "warn" : "ok" },
        [],
        simulatorSection(st.simulator, { run: (action, value) => runAction(def.id, action, null, value), running: state.running, nowMs }),
      ),
    );
  }

  if (st.docker_df?.length) {
    sections.push(
      collapsible(
        def.id,
        "docker",
        "Docker disk",
        dockerSummary(st.docker_df, byKey.docker),
        byKey.docker,
        el("ul", { class: "rows" }, st.docker_df.map((r) => el("li", {}, el("span", { class: "grow" }, r.type), el("span", { class: "muted small" }, `${r.active}/${r.total} in use`), el("span", { class: "num" }, formatBytes(r.size_bytes))))),
      ),
    );
  }

  if (st.actions?.enabled) {
    const jobs = ["refresh", "prune-build-cache", "prune-images", "prune-build-cache-all"];
    sections.push(
      collapsible(
        def.id,
        "actions",
        "Maintenance",
        actionsSummary(state.running, def.id, jobs.length),
        [],
        el("div", { class: "actions" }, jobs.map((a) => actionButton(def.id, a))),
      ),
    );
  }

  if (sections.length) {
    card.append(
      el(
        "div",
        { class: "sect-tools" },
        el("span", { class: "muted small grow" }, "Details"),
        el("button", { type: "button", class: "chip-btn small-btn", "data-fk": `all:${def.id}:open`, onclick: () => setAllSections(def.id, true) }, icon("expand"), el("span", {}, "Expand all")),
        el("button", { type: "button", class: "chip-btn small-btn", "data-fk": `all:${def.id}:close`, onclick: () => setAllSections(def.id, false) }, icon("collapse"), el("span", {}, "Collapse all")),
      ),
      el("div", { class: "sects" }, sections),
    );
  }
  return card;
}

// "cert 62 d" in a site row (https sites only): muted while fine, amber / red under 14 / 5 days.
function certTag(s) {
  if (!("cert_days" in s)) return null;
  const lvl = certLevel(s.cert_days);
  if (lvl == null) return el("span", { class: "cert none", title: `Certificate not checked: ${s.cert_error || "unknown"}` }, "cert ?");
  const d = Math.floor(s.cert_days);
  const title = `TLS certificate of ${s.cert_host}: ${d} days left. Caddy renews it at about 30 days left.`;
  return el("span", { class: `cert ${lvl}`, title }, s.cert_days <= 0 ? "cert expired" : `cert ${d} d`);
}

// ---------- backups ----------
// Last good dump per database (status.backups, copied by the collector from status/backups.json) and the
// "Back up now" button. Only servers with a backups section in their config (the A1) have it.

function backupsBody(def, st) {
  const b = st.backups;
  const nowMs = state.nowMs;
  const rows = (b.databases || []).map((d) => {
    const lvl = backupLevel(d, nowMs);
    const at = Date.parse(d.at || "");
    const when = Number.isNaN(at) ? "no backup yet" : formatAge(nowMs - at);
    return el(
      "li",
      {},
      dot(lvl),
      el("span", { class: "grow" }, d.name, d.verified ? el("span", { class: "tag ok" }, "verified") : null),
      el("span", { class: "muted small" }, `${when} -- ${d.kept} kept`),
      el("span", { class: "num" }, formatBytes(d.bytes)),
    );
  });
  return [
    el("ul", { class: "rows" }, rows),
    b.error ? el("div", { class: "backup-error small" }, `Last run failed: ${b.error}`) : null,
    st.actions?.enabled ? el("div", { class: "backup-actions" }, actionButton(def.id, "backup-now")) : null,
  ];
}

// ---------- overview ----------

function serverSummaryCard(def, st) {
  const s = serverSummary(st, state.nowMs);
  const view = viewFor(def.id);
  return el(
    "article",
    { class: `card mini ${s.level}` },
    el(
      "a",
      { class: "mini-head", href: `#${view}`, "data-fk": `mini:${def.id}`, "aria-label": `Open ${def.id}: ${LEVEL_TEXT[s.level]}` },
      el("div", { class: "server-icon" }, icon("server")),
      el("div", { class: "grow" }, el("h2", {}, def.id), el("div", { class: "muted small" }, st ? st.label : "no data yet")),
      el("span", { class: `pill ${s.level}` }, dot(s.level), LEVEL_TEXT[s.level]),
      icon("chevron", "icon mini-chev"),
    ),
    s.facts.length ? el("div", { class: "facts" }, s.facts.map((f) => el("div", { class: "fact" }, el("div", { class: "fact-value" }, f.value), el("div", { class: "fact-label" }, f.label)))) : null,
    problemList(def.id, s.problems, true),
  );
}

// ---------- activity ----------

function runningCard() {
  const r = state.running;
  if (!r) return null;
  return el(
    "section",
    { class: "running-card spinning" },
    el("div", { class: "tl-dot run" }, icon("refresh", "icon tiny")),
    el(
      "div",
      { class: "grow" },
      el("div", {}, el("strong", {}, `${r.server} -- ${r.label}`)),
      el("div", { class: "muted small" }, `Running since ${new Date(r.startedAt).toLocaleTimeString()}. Other buttons wait until it is done.`),
    ),
  );
}

function historySection() {
  const items = state.history.slice(0, 12);
  return el(
    "section",
    { class: "section first" },
    el("div", { class: "section-head" }, el("h2", {}, "Recent actions"), el("span", { class: "muted small" }, items.length ? `last ${items.length}` : "")),
    items.length
      ? el(
          "ul",
          { class: "timeline" },
          items.map((h) =>
            el(
              "li",
              { class: h.ok ? "ok" : "bad" },
              el("div", { class: "tl-dot" }, icon(h.ok ? "check" : "alert", "icon tiny")),
              el(
                "div",
                { class: "grow" },
                el("div", {}, el("strong", {}, `${h.server} -- ${h.label}${h.target ? ` ${h.target}` : ""}`)),
                el("div", { class: "muted small" }, `${h.message}${h.ms != null ? ` -- ${(h.ms / 1000).toFixed(1)} s` : ""}`),
              ),
              el("div", { class: "muted small num" }, formatAge(state.nowMs - Date.parse(h.at))),
            ),
          ),
        )
      : el("div", { class: "empty" }, "No actions yet. Buttons on each server view run one of a fixed list of safe jobs."),
  );
}

// ---------- views (tabs) ----------
// #overview (default), #a1, #a2, #activity; #a1/containers also opens that section. The four panels are always
// rendered, the tabs only show one, so switching is instant and the refresh never changes the view.

const router = { view: null, scroll: {}, pending: null };
const panel = (id) => document.getElementById(`panel-${id}`);
const tab = (id) => document.getElementById(`tab-${id}`);

function showView(view, { focusPanel = false } = {}) {
  const prev = router.view;
  if (prev && prev !== view) router.scroll[prev] = window.scrollY;
  router.view = view;
  for (const v of VIEWS) {
    const on = v.id === view;
    const t = tab(v.id);
    t.setAttribute("aria-selected", String(on));
    t.tabIndex = on ? 0 : -1;
    panel(v.id).hidden = !on;
  }
  updateTitle();
  if (prev !== view) window.scrollTo(0, router.scroll[view] || 0);
  if (focusPanel) panel(view).focus({ preventScroll: true });
}

function onHashChange() {
  const { view, section } = parseView(location.hash);
  // a tab keeps the focus; a link in the page (or Back) moves it to the new panel
  const fromTab = document.activeElement?.getAttribute("role") === "tab";
  showView(view, { focusPanel: !fromTab && router.view !== null });
  if (location.hash && location.hash !== `#${view}`) history.replaceState(null, "", `#${view}`);
  const server = VIEWS.find((v) => v.id === view)?.server;
  if (section && server) revealSection(server, section);
}

// Arrow keys move between tabs (and show that view), Home / End jump, Space works like Enter.
document.querySelector("[role=tablist]").addEventListener("keydown", (e) => {
  const ids = VIEWS.map((v) => v.id);
  const i = ids.indexOf(e.target.id.replace("tab-", ""));
  if (i < 0) return;
  let next = null;
  if (e.key === "ArrowRight" || e.key === "ArrowDown") next = ids[(i + 1) % ids.length];
  else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = ids[(i - 1 + ids.length) % ids.length];
  else if (e.key === "Home") next = ids[0];
  else if (e.key === "End") next = ids[ids.length - 1];
  else if (e.key === " ") {
    e.preventDefault();
    e.target.click();
    return;
  }
  if (!next) return;
  e.preventDefault();
  tab(next).focus();
  // replace, not push: arrowing through the tabs should not fill the Back history
  history.replaceState(null, "", `#${next}`);
  showView(next);
});

function updateTabs(levels) {
  for (const v of VIEWS) {
    const badge = document.querySelector(`[data-badge="${v.id}"]`);
    if (v.id === "activity") {
      const n = state.running ? 1 : 0;
      badge.className = n ? "tab-badge count" : "tab-badge";
      badge.replaceChildren(n ? String(n) : "", n ? el("span", { class: "sr-only" }, " action running") : "");
      continue;
    }
    const lvl = levels[v.id];
    badge.className = lvl ? `tab-badge ${lvl}` : "tab-badge";
    badge.replaceChildren(lvl ? el("span", { class: "sr-only" }, ` -- ${LEVEL_TEXT[lvl]}`) : "");
  }
}

function updateTitle() {
  const overall = state.statuses.map((st) => evaluate(st, state.nowMs).level);
  const worst = !state.loaded ? "" : overall.includes("bad") ? "PROBLEM -- " : overall.includes("warn") ? "Look -- " : "OK -- ";
  document.title = `${worst}${viewLabel(router.view)} -- Servers`;
}

// Focus survives a re-render: focusable elements carry a stable data-fk key.
let lastFocusKey = null;
document.addEventListener("focusin", (e) => {
  const k = e.target?.dataset?.fk;
  if (k) lastFocusKey = k;
});

function focusKey(key) {
  if (!key) return false;
  const node = document.getElementById("app").querySelector(`[data-fk="${CSS.escape(key)}"]`);
  if (!node || node.disabled || node.closest("[hidden]")) return false;
  node.focus({ preventScroll: true });
  return true;
}

// A dialog gives the focus back to the element that opened it; if a refresh replaced that element meanwhile,
// use the new one with the same key.
for (const id of ["confirm", "logs", "pw"]) {
  document.getElementById(id).addEventListener("close", () => {
    setTimeout(() => {
      const a = document.activeElement;
      const lost = !a || a === document.body || a.closest("dialog:not([open])");
      if (lost && !document.querySelector("dialog[open]")) focusKey(lastFocusKey);
    }, 0);
  });
}

function render() {
  const app = document.getElementById("app");
  const active = document.activeElement;
  const keepKey = active && app.contains(active) ? active.dataset.fk || null : null;
  const y = window.scrollY;

  panel("overview").replaceChildren(
    hero(),
    alertsPanel(),
    appsSection() || "",
    el("div", { class: "section-head spaced" }, el("h2", {}, "Servers"), el("span", { class: "muted small" }, "Tap for details")),
    el("div", { class: "minis" }, SERVERS.map((s, i) => serverSummaryCard(s, state.statuses[i]))),
  );
  SERVERS.forEach((s, i) => panel(viewFor(s.id)).replaceChildren(serverView(s, state.statuses[i])));
  panel("activity").replaceChildren(runningCard() || "", historySection());

  if (keepKey) focusKey(keepKey);
  if (window.scrollY !== y) window.scrollTo(0, y);
  updateTabs(tabLevels(state.statuses, SERVERS.map((s) => s.id), state.nowMs));
  updateTitle();
  if (router.pending) revealSection(router.pending.serverId, router.pending.id);
}

// The session cookie ran out (or was never there): go to the sign-in page and come back here after.
function toLogin() {
  location.replace(`/login?next=${encodeURIComponent(location.pathname + location.hash)}`);
}

async function load(file) {
  try {
    const res = await fetch(file, { cache: "no-store" });
    if (res.status === 401) {
      toLogin();
      return null;
    }
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

let timer = null;

async function refresh() {
  const btn = document.getElementById("refresh");
  btn.classList.add("spinning");
  const [a1, a2, hist, alerts] = await Promise.all([
    load(SERVERS[0].file),
    load(SERVERS[1].file),
    load(HISTORY_FILE),
    load(ALERT_FILE),
    loadTrends(), // history block below; keeps its own data
  ]);
  state.statuses = [a1, a2];
  state.history = hist?.items || [];
  state.alerts = alerts;
  state.nowMs = Date.now();
  state.loaded = true;
  state.updatedText = `checked ${new Date(state.nowMs).toLocaleTimeString()}`;
  render();
  btn.classList.remove("spinning");
  clearTimeout(timer);
  timer = setTimeout(refresh, REFRESH_MS);
}

document.getElementById("refresh").addEventListener("click", refresh);
// ---------- change password ----------

const pw = {
  dialog: document.getElementById("pw"),
  form: document.getElementById("pw-form"),
  current: document.getElementById("pw-current"),
  next: document.getElementById("pw-new"),
  again: document.getElementById("pw-again"),
  meter: document.getElementById("pw-meter"),
  hint: document.getElementById("pw-hint"),
  error: document.getElementById("pw-error"),
  save: document.getElementById("pw-save"),
};

// A rough guide only: length and variety. The server enforces the real rule (12+ characters).
function strength(p) {
  if (!p) return 0;
  let score = Math.min(p.length, 24) / 24;
  const kinds = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(p)).length;
  score = score * 0.75 + (kinds / 4) * 0.25;
  return p.length < 12 ? Math.min(score, 0.3) : score;
}

pw.next.addEventListener("input", () => {
  const s = strength(pw.next.value);
  pw.meter.style.width = `${Math.round(s * 100)}%`;
  pw.meter.style.background = s < 0.35 ? "var(--bad)" : s < 0.65 ? "var(--warn)" : "var(--ok)";
  pw.hint.textContent =
    pw.next.value.length < 12
      ? `${12 - pw.next.value.length} more characters needed`
      : s < 0.65
        ? "OK. Longer is stronger."
        : "Strong password";
});

document.getElementById("pw-show").addEventListener("change", (e) => {
  for (const f of [pw.current, pw.next, pw.again]) f.type = e.target.checked ? "text" : "password";
});

document.getElementById("pw-open").addEventListener("click", () => {
  pw.form.reset();
  for (const f of [pw.current, pw.next, pw.again]) f.type = "password";
  pw.error.hidden = true;
  pw.meter.style.width = "0";
  pw.hint.textContent = "At least 12 characters. A few random words work well.";
  pw.dialog.showModal();
  pw.current.focus();
});
document.getElementById("pw-cancel").addEventListener("click", () => pw.dialog.close());

pw.form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const fail = (text) => {
    pw.error.textContent = text;
    pw.error.hidden = false;
  };
  pw.error.hidden = true;
  if (!pw.current.value) return fail("Enter your current password.");
  if (pw.next.value.length < 12) return fail("New password needs at least 12 characters.");
  if (pw.next.value !== pw.again.value) return fail("The two new passwords are not the same.");
  pw.save.disabled = true;
  try {
    const res = await fetch("/auth/password", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Ops-Request": "1" },
      body: JSON.stringify({ current: pw.current.value, new: pw.next.value }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) {
      pw.dialog.close();
      toast(true, "Password changed", data.message);
    } else {
      fail(data.message || `Could not change it (${res.status}).`);
    }
  } catch {
    fail("Could not reach the server.");
  }
  pw.save.disabled = false;
});

document.getElementById("logout").addEventListener("click", async () => {
  await fetch("/auth/logout", { method: "POST", headers: { "X-Ops-Request": "1" } }).catch(() => null);
  location.replace("/login");
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && !state.running) refresh();
});
if ("scrollRestoration" in history) history.scrollRestoration = "manual"; // each view keeps its own scroll
window.addEventListener("hashchange", onHashChange);
onHashChange();
refresh();

// ---------- pwa ----------
// Home-screen app: the service worker only shows an offline page when the network is gone (see sw.js).
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => null);
}
