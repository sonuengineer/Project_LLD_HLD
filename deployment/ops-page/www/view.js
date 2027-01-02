// Views, sections and their one-line summaries. Pure functions: no DOM, so node --test can check them
// (test/ui.test.mjs). app.js builds the page from these.
import { evaluate, containerLevel, isFinishedJob, siteLevel, backupLevel, certLevel, formatBytes, formatAge, LEVELS } from "./rules.js";

// The four views, in tab order. id = the location hash without "#".
export const VIEWS = [
  { id: "overview", label: "Overview" },
  { id: "a1", label: "A1", server: "A1" },
  { id: "a2", label: "A2", server: "A2" },
  { id: "activity", label: "Activity" },
];

// The collapsible sections of a server view, in page order.
export const SECTIONS = [
  { id: "sites", label: "Sites" },
  { id: "containers", label: "Containers" },
  { id: "databases", label: "Databases" },
  { id: "backups", label: "Backups" },
  { id: "simulator", label: "Simulator" },
  { id: "docker", label: "Docker disk" },
  { id: "actions", label: "Maintenance" },
];

// "#a1", "#a1/containers", "a2", "" -> { view, section }. Unknown view -> overview; unknown section -> null.
export function parseView(hash) {
  const raw = String(hash ?? "").replace(/^#/, "").trim().toLowerCase();
  const [v, s] = raw.split("/");
  const view = VIEWS.find((x) => x.id === v);
  if (!view) return { view: "overview", section: null };
  const section = view.server && SECTIONS.some((x) => x.id === s) ? s : null;
  return { view: view.id, section };
}

export function viewFor(serverId) {
  return VIEWS.find((v) => v.server === serverId)?.id ?? "overview";
}

export function viewLabel(id) {
  return VIEWS.find((v) => v.id === id)?.label ?? "Overview";
}

export function worstLevel(levels) {
  return levels.reduce((acc, l) => (LEVELS.indexOf(l) > LEVELS.indexOf(acc) ? l : acc), "ok");
}

// Which section of a server view shows a problem (rules.js keys). null = the always-visible top (metrics).
export function problemSection(key) {
  const k = String(key || "");
  if (k.startsWith("container:")) return "containers";
  if (k.startsWith("site:") || k.startsWith("cert:")) return "sites";
  if (k.startsWith("backup:") || k === "backup-error") return "backups";
  if (k === "build-cache") return "docker";
  return null;
}

// problems -> { sectionId: [problems] } (only sections with at least one problem).
export function problemsBySection(problems) {
  const out = {};
  for (const p of problems || []) {
    const s = problemSection(p.key);
    if (!s) continue;
    (out[s] ||= []).push(p);
  }
  return out;
}

// A stable text for "these problems": a section the owner closed stays closed until this changes.
export function problemSignature(problems) {
  return (problems || [])
    .map((p) => `${p.level}:${p.key}`)
    .sort()
    .join("|");
}

// Should a section be open? saved = what the page remembers for it ({ open, dismissed }) or undefined.
// A section with a problem opens by itself, unless the owner closed it while it showed exactly these problems.
export function sectionOpen(saved, signature) {
  if (signature && saved?.dismissed !== signature) return true;
  return Boolean(saved?.open);
}

// What to remember after the owner opens or closes a section.
export function toggledState(open, signature) {
  return { open: Boolean(open), dismissed: !open && signature ? signature : null };
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function sitesSummary(sites) {
  const list = sites || [];
  const down = list.filter((s) => siteLevel(s) === "bad").length;
  const slow = list.filter((s) => siteLevel(s) === "warn").length;
  const hosts = new Map();
  for (const s of list) {
    const l = certLevel(s.cert_days);
    if (l && l !== "ok" && s.cert_host) hosts.set(s.cert_host, l);
  }
  const parts = [down || slow ? `${list.length - down} up` : "all up"];
  if (down) parts.push(`${down} down`);
  if (slow) parts.push(`${slow} slow`);
  if (hosts.size) parts.push(`${plural(hosts.size, "certificate")} expiring`);
  const level = worstLevel([...list.map((s) => siteLevel(s)), ...hosts.values()]);
  return { text: `${plural(list.length, "site")} -- ${parts.join(", ")}`, level };
}

export function containersSummary(containers, nowMs) {
  const list = containers || [];
  const running = list.filter((c) => c.state === "running").length;
  const jobs = list.filter(isFinishedJob).length;
  const levels = list.map((c) => containerLevel(c, nowMs));
  const warn = levels.filter((l) => l === "warn").length;
  const bad = levels.filter((l) => l === "bad").length;
  const parts = [`${running} running`];
  if (warn) parts.push(plural(warn, "warning"));
  if (bad) parts.push(plural(bad, "problem"));
  if (jobs) parts.push(plural(jobs, "finished job"));
  return { text: parts.join(", "), level: worstLevel(levels) };
}

export function databasesSummary(databases) {
  const list = databases || [];
  const bytes = list.reduce((a, d) => a + (d.bytes || 0), 0);
  return { text: `${plural(list.length, "database")} -- ${formatBytes(bytes)}`, level: "ok" };
}

// The oldest "last good backup" across the databases: how far behind the backups are.
export function oldestBackupMs(backups, nowMs) {
  const list = backups?.databases || [];
  if (!list.length) return null;
  let oldest = 0;
  for (const d of list) {
    const at = Date.parse(d.at || "");
    if (Number.isNaN(at)) return Infinity;
    oldest = Math.max(oldest, nowMs - at);
  }
  return oldest;
}

export function backupsSummary(backups, nowMs) {
  const list = backups?.databases || [];
  const levels = list.map((d) => backupLevel(d, nowMs));
  const late = levels.filter((l) => l !== "ok").length;
  const age = oldestBackupMs(backups, nowMs);
  const parts = [plural(list.length, "database")];
  if (age === Infinity) parts.push("not all backed up yet");
  else if (age != null) parts.push(`oldest ${formatAge(age)}`);
  if (late) parts.push(`${late} overdue`);
  if (backups?.error) parts.push("last run failed");
  return { text: parts.join(" -- "), level: worstLevel([...levels, backups?.error ? "warn" : "ok"]) };
}

export function dockerSummary(df, problems) {
  const list = df || [];
  const total = list.reduce((a, r) => a + (r.size_bytes || 0), 0);
  const cache = list.find((r) => r.type === "Build Cache");
  const text = `${formatBytes(total)} in all${cache ? ` -- build cache ${formatBytes(cache.size_bytes)}` : ""}`;
  return { text, level: worstLevel((problems || []).map((p) => p.level)) };
}

export function actionsSummary(running, serverId, count) {
  if (running && running.server === serverId) return { text: `running: ${running.label || running.action}`, level: "ok" };
  return { text: `${plural(count, "fixed job")}`, level: "ok" };
}

// The compact card on the overview: the numbers that tell at a glance whether a server is fine.
export function serverSummary(st, nowMs) {
  const verdict = evaluate(st, nowMs);
  if (!st) return { level: verdict.level, problems: verdict.problems, facts: [] };
  const facts = [];
  if (st.memory && st.memory.total_mb > 0) {
    const used = 100 - (st.memory.available_mb * 100) / st.memory.total_mb;
    facts.push({ label: "Memory", value: `${Math.round(used)}%` });
  }
  if (st.disk) facts.push({ label: "Disk", value: `${Math.round(st.disk.used_pct)}%` });
  if (st.load) facts.push({ label: "Load", value: `${st.load[1]}` });
  const containers = st.containers || [];
  if (containers.length) {
    const running = containers.filter((c) => c.state === "running").length;
    const expected = containers.filter((c) => !isFinishedJob(c)).length;
    facts.push({ label: "Containers", value: `${running}/${expected}` });
  }
  const sites = st.sites || [];
  if (sites.length) facts.push({ label: "Sites up", value: `${sites.filter((s) => siteLevel(s) !== "bad").length}/${sites.length}` });
  if (st.backups) {
    const age = oldestBackupMs(st.backups, nowMs);
    facts.push({ label: "Backup", value: age == null ? "--" : age === Infinity ? "missing" : formatAge(age).replace(" ago", "") });
  }
  return { level: verdict.level, problems: verdict.problems, facts };
}

// Dot level per tab: overview = worst of both servers, a server = its verdict, activity = none.
export function tabLevels(statuses, serverIds, nowMs) {
  const out = { activity: null };
  const levels = serverIds.map((id, i) => {
    const lvl = evaluate(statuses[i], nowMs).level;
    out[viewFor(id)] = lvl;
    return lvl;
  });
  out.overview = worstLevel(levels);
  return out;
}
