// What counts as fine, worth a look, or a problem. Pure functions: no DOM, so node --test can check them.

export const LIMITS = {
  staleMs: 3 * 60 * 1000, // no report for 3 minutes = the collector or the server is down
  diskWarnPct: 80,
  diskBadPct: 90,
  memWarnPct: 10, // available memory below 10 % of total
  memBadPct: 5,
  loadWarnPerCpu: 2,
  containerMemWarnPct: 90, // of the container's limit (or of the host when it has none)
  siteSlowMs: 3000,
  buildCacheWarnBytes: 5 * 1000 ** 3,
  recentRestartMs: 60 * 60 * 1000, // started less than an hour ago
  backupWarnMs: 26 * 60 * 60 * 1000, // daily backup: one missed run + slack
  backupBadMs: 50 * 60 * 60 * 1000,
  certWarnDays: 14, // Caddy renews at about 30 days left, so under 14 means renewal keeps failing
  certBadDays: 5,
};

export const LEVELS = ["ok", "warn", "bad"];

function worst(a, b) {
  return LEVELS.indexOf(b) > LEVELS.indexOf(a) ? b : a;
}

// A one-off job (migrate, init) that finished with exit code 0 is fine.
export function isFinishedJob(c) {
  return c.state === "exited" && c.exit_code === 0;
}

export function containerLevel(c, nowMs, limits = LIMITS) {
  if (isFinishedJob(c)) return "ok";
  if (c.state !== "running") return "bad";
  if (c.health === "unhealthy") return "bad";
  if (c.health === "starting") return "warn";
  if (c.mem_pct != null && c.mem_pct >= limits.containerMemWarnPct) return "warn";
  const started = Date.parse(c.started_at || "");
  if (!Number.isNaN(started) && nowMs - started < limits.recentRestartMs && (c.restarts ?? 0) > 0) return "warn";
  return "ok";
}

export function siteLevel(s, limits = LIMITS) {
  if (s.error || s.status == null || s.status >= 400) return "bad";
  if (s.ms > limits.siteSlowMs) return "warn";
  return "ok";
}

// One database's backup entry -> ok / warn (missing or over 26 h old) / bad (over 50 h).
export function backupLevel(b, nowMs, limits = LIMITS) {
  const at = Date.parse(b.at || "");
  if (Number.isNaN(at)) return "warn";
  if (nowMs - at > limits.backupBadMs) return "bad";
  if (nowMs - at > limits.backupWarnMs) return "warn";
  return "ok";
}

// Days left on a site's TLS certificate -> ok / warn (under 14) / bad (under 5); not a number -> null.
export function certLevel(days, limits = LIMITS) {
  if (typeof days !== "number" || Number.isNaN(days)) return null;
  if (days < limits.certBadDays) return "bad";
  if (days < limits.certWarnDays) return "warn";
  return "ok";
}

export function certText(host, days) {
  if (days <= 0) return `Certificate for ${host} has expired`;
  const n = Math.floor(days);
  if (n < 1) return `Certificate for ${host} expires within a day`;
  return `Certificate for ${host} expires in ${n} day${n === 1 ? "" : "s"}`;
}

// One server's JSON -> { level, problems: [{ level, key, text }] }.
// key names the thing that is wrong and stays the same while its numbers change (alerts use it).
// deployment/ops-page/rules.py is the same logic in Python; test/fixtures/rules-cases.json keeps them equal.
export function evaluate(st, nowMs, limits = LIMITS) {
  const problems = [];
  const add = (level, key, text) => problems.push({ level, key, text });

  if (!st) return { level: "bad", problems: [{ level: "bad", key: "missing", text: "No status file yet" }] };

  const age = nowMs - st.collected_at_ms;
  if (age > limits.staleMs) add("bad", "stale", `No report for ${Math.round(age / 60000)} min`);

  const d = st.disk;
  if (d) {
    if (d.used_pct >= limits.diskBadPct) add("bad", "disk", `Disk ${d.used_pct}% full`);
    else if (d.used_pct >= limits.diskWarnPct) add("warn", "disk", `Disk ${d.used_pct}% full`);
  }

  const m = st.memory;
  if (m && m.total_mb > 0) {
    const availPct = (m.available_mb * 100) / m.total_mb;
    if (availPct < limits.memBadPct) add("bad", "memory", `Only ${Math.round(availPct)}% memory free`);
    else if (availPct < limits.memWarnPct) add("warn", "memory", `Only ${Math.round(availPct)}% memory free`);
  }

  if (st.load && st.cpus && st.load[1] / st.cpus > limits.loadWarnPerCpu) {
    add("warn", "load", `High load ${st.load[1]} on ${st.cpus} CPUs`);
  }

  for (const c of st.containers || []) {
    const lvl = containerLevel(c, nowMs, limits);
    if (lvl === "ok") continue;
    const stopped = c.exit_code != null ? `${c.state} (code ${c.exit_code})` : c.state;
    let why = c.state !== "running" ? stopped : c.health === "unhealthy" || c.health === "starting" ? c.health : "";
    if (!why && c.mem_pct >= limits.containerMemWarnPct) why = `memory ${c.mem_pct}% of limit`;
    if (!why) why = "restarted recently";
    add(lvl, `container:${c.name}`, `${c.name}: ${why}`);
  }

  for (const s of st.sites || []) {
    const lvl = siteLevel(s, limits);
    if (lvl === "bad") add("bad", `site:${s.name}`, `${s.name} down (${s.status ?? s.error})`);
    else if (lvl === "warn") add("warn", `site:${s.name}`, `${s.name} slow (${s.ms} ms)`);
  }

  const certHosts = new Set(); // two sites on one host share one certificate: one problem per host
  for (const s of st.sites || []) {
    const lvl = certLevel(s.cert_days, limits);
    if (lvl == null || !s.cert_host || certHosts.has(s.cert_host)) continue;
    certHosts.add(s.cert_host);
    if (lvl !== "ok") add(lvl, `cert:${s.cert_host}`, certText(s.cert_host, s.cert_days));
  }

  const cache = (st.docker_df || []).find((r) => r.type === "Build Cache");
  if (cache && cache.size_bytes >= limits.buildCacheWarnBytes) {
    add("warn", "build-cache", `Build cache ${formatBytes(cache.size_bytes)}`);
  }

  const b = st.backups;
  if (b) {
    for (const db of b.databases || []) {
      const lvl = backupLevel(db, nowMs, limits);
      if (lvl === "ok") continue;
      const at = Date.parse(db.at || "");
      const text = Number.isNaN(at) ? `No backup of ${db.name} yet` : `Backup of ${db.name} is ${Math.round((nowMs - at) / 3600000)} h old`;
      add(lvl, `backup:${db.name}`, text);
    }
    if (b.error) add("warn", "backup-error", `Last backup run failed: ${b.error}`);
  }

  for (const e of st.errors || []) add("warn", `collector:${e.split(":")[0]}`, `Collector: ${e}`);

  const level = problems.reduce((acc, p) => worst(acc, p.level), "ok");
  return { level, problems };
}

export function formatBytes(n) {
  if (n == null) return "-";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i += 1;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function formatDuration(seconds) {
  if (seconds == null) return "-";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export function formatAge(ms) {
  if (ms < 60000) return `${Math.max(0, Math.round(ms / 1000))} s ago`;
  return `${formatDuration(Math.round(ms / 1000))} ago`;
}
