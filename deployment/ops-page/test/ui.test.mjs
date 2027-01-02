// Ops page views and sections (www/view.js): hash routing, which section shows a problem, open/closed state and
// the one-line section summaries.
// Run: node --test deployment/ops-page/test/ui.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  VIEWS,
  SECTIONS,
  parseView,
  viewFor,
  viewLabel,
  worstLevel,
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
  oldestBackupMs,
} from "../www/view.js";
import { evaluate } from "../www/rules.js";

const NOW = Date.parse("2027-01-01T06:00:00Z");
const H = 3600 * 1000;

function healthy(overrides = {}) {
  return {
    schema: 1,
    server: "A1",
    label: "A1 test",
    collected_at_ms: NOW - 20_000,
    uptime_s: 86400,
    cpus: 4,
    load: [0.3, 0.4, 0.5],
    memory: { total_mb: 10000, available_mb: 6000 },
    disk: { used_pct: 31.4, free_gb: 66, total_gb: 96 },
    containers: [
      { name: "api", state: "running", health: "healthy", restarts: 0, started_at: "2026-12-30T00:00:00Z", mem_pct: 30 },
      { name: "web", state: "running", health: null, restarts: 0, started_at: "2026-12-30T00:00:00Z", mem_pct: 10 },
      { name: "migrate", state: "exited", exit_code: 0 },
    ],
    docker_df: [
      { type: "Images", size_bytes: 3_000_000_000, active: 4, total: 6 },
      { type: "Build Cache", size_bytes: 1_500_000_000, reclaimable_bytes: 0, active: 0, total: 3 },
    ],
    sites: [
      { name: "NeoCBS", status: 200, ms: 290, error: null, cert_host: "neocbs.example", cert_days: 62 },
      { name: "Food", status: 200, ms: 120, error: null, cert_host: "food.example", cert_days: 60 },
    ],
    databases: [{ name: "mirvo", container: "pg", bytes: 12_000_000 }],
    errors: [],
    ...overrides,
  };
}

test("parseView: the four views, default and unknown hashes", () => {
  assert.deepEqual(VIEWS.map((v) => v.id), ["overview", "a1", "a2", "activity"]);
  assert.deepEqual(parseView(""), { view: "overview", section: null });
  assert.deepEqual(parseView("#"), { view: "overview", section: null });
  assert.deepEqual(parseView(undefined), { view: "overview", section: null });
  assert.deepEqual(parseView("#a1"), { view: "a1", section: null });
  assert.deepEqual(parseView("a2"), { view: "a2", section: null });
  assert.deepEqual(parseView("#A1"), { view: "a1", section: null });
  assert.deepEqual(parseView("#activity"), { view: "activity", section: null });
  assert.deepEqual(parseView("#nope"), { view: "overview", section: null });
  assert.deepEqual(parseView("#card-A1"), { view: "overview", section: null }); // old anchor from before the tabs
  assert.deepEqual(parseView("#constructor"), { view: "overview", section: null });
});

test("parseView: a section only on a server view and only a known one", () => {
  assert.deepEqual(parseView("#a1/containers"), { view: "a1", section: "containers" });
  assert.deepEqual(parseView("#a2/backups"), { view: "a2", section: "backups" });
  assert.deepEqual(parseView("#a1/bogus"), { view: "a1", section: null });
  assert.deepEqual(parseView("#overview/containers"), { view: "overview", section: null });
  assert.deepEqual(parseView("#activity/sites"), { view: "activity", section: null });
});

test("viewFor / viewLabel", () => {
  assert.equal(viewFor("A1"), "a1");
  assert.equal(viewFor("A2"), "a2");
  assert.equal(viewFor("A9"), "overview");
  assert.equal(viewLabel("activity"), "Activity");
  assert.equal(viewLabel("a2"), "A2");
  assert.equal(viewLabel(null), "Overview");
});

test("worstLevel", () => {
  assert.equal(worstLevel([]), "ok");
  assert.equal(worstLevel(["ok", "warn"]), "warn");
  assert.equal(worstLevel(["warn", "bad", "ok"]), "bad");
});

test("problemSection maps every rules.js key to the section that shows it", () => {
  assert.equal(problemSection("container:api"), "containers");
  assert.equal(problemSection("site:NeoCBS"), "sites");
  assert.equal(problemSection("cert:food.example"), "sites");
  assert.equal(problemSection("backup:mirvo"), "backups");
  assert.equal(problemSection("backup-error"), "backups");
  assert.equal(problemSection("build-cache"), "docker");
  for (const k of ["stale", "missing", "disk", "memory", "load", "collector:docker"]) assert.equal(problemSection(k), null, k);
  // every section the mapping names exists
  const ids = new Set(SECTIONS.map((s) => s.id));
  for (const k of ["container:x", "site:x", "backup:x", "build-cache"]) assert.ok(ids.has(problemSection(k)));
});

test("problemsBySection groups evaluate() output", () => {
  const st = healthy({
    disk: { used_pct: 85, free_gb: 10, total_gb: 96 },
    containers: [{ name: "api", state: "exited", exit_code: 1 }],
    docker_df: [{ type: "Build Cache", size_bytes: 6e9, reclaimable_bytes: 0 }],
  });
  const g = problemsBySection(evaluate(st, NOW).problems);
  assert.deepEqual(Object.keys(g).sort(), ["containers", "docker"]);
  assert.equal(g.containers[0].key, "container:api");
  assert.deepEqual(problemsBySection([]), {});
});

test("problemSignature is order independent and includes the level", () => {
  const a = [{ level: "warn", key: "container:a" }, { level: "bad", key: "container:b" }];
  assert.equal(problemSignature(a), problemSignature([...a].reverse()));
  assert.notEqual(problemSignature(a), problemSignature([{ level: "bad", key: "container:a" }, a[1]]));
  assert.equal(problemSignature([]), "");
  assert.equal(problemSignature(undefined), "");
});

test("sectionOpen: remembered state, problems open it, a close while showing them sticks", () => {
  assert.equal(sectionOpen(undefined, ""), false); // default closed
  assert.equal(sectionOpen({ open: true }, ""), true);
  assert.equal(sectionOpen({ open: false }, ""), false);
  assert.equal(sectionOpen(undefined, "warn:container:a"), true); // a problem opens it
  assert.equal(sectionOpen({ open: false, dismissed: null }, "warn:container:a"), true);
  // the owner closed it while it showed exactly this problem: stays closed
  const closed = toggledState(false, "warn:container:a");
  assert.deepEqual(closed, { open: false, dismissed: "warn:container:a" });
  assert.equal(sectionOpen(closed, "warn:container:a"), false);
  // a new or worse problem opens it again
  assert.equal(sectionOpen(closed, "bad:container:a"), true);
  assert.equal(sectionOpen(closed, "warn:container:a|warn:container:b"), true);
  // the problem went away: back to the remembered (closed) state
  assert.equal(sectionOpen(closed, ""), false);
  // opened by hand: nothing dismissed
  assert.deepEqual(toggledState(true, "warn:container:a"), { open: true, dismissed: null });
  assert.deepEqual(toggledState(false, ""), { open: false, dismissed: null });
});

test("sitesSummary", () => {
  assert.deepEqual(sitesSummary(healthy().sites), { text: "2 sites -- all up", level: "ok" });
  const sites = [
    { name: "a", status: 200, ms: 100 },
    { name: "b", status: null, ms: 5000, error: "URLError: timed out" },
    { name: "c", status: 200, ms: 4000 },
  ];
  assert.deepEqual(sitesSummary(sites), { text: "3 sites -- 2 up, 1 down, 1 slow", level: "bad" });
  const certs = [
    { name: "a", status: 200, ms: 100, cert_host: "x.example", cert_days: 10 },
    { name: "b", status: 200, ms: 100, cert_host: "x.example", cert_days: 10 },
  ];
  assert.deepEqual(sitesSummary(certs), { text: "2 sites -- all up, 1 certificate expiring", level: "warn" });
  assert.deepEqual(sitesSummary([{ name: "a", status: 200, ms: 1 }]), { text: "1 site -- all up", level: "ok" });
});

test("containersSummary", () => {
  assert.deepEqual(containersSummary(healthy().containers, NOW), { text: "2 running, 1 finished job", level: "ok" });
  const list = [
    ...healthy().containers,
    { name: "hot", state: "running", health: "healthy", restarts: 0, started_at: "2026-12-30T00:00:00Z", mem_pct: 95 },
    { name: "dead", state: "exited", exit_code: 137 },
  ];
  assert.deepEqual(containersSummary(list, NOW), { text: "3 running, 1 warning, 1 problem, 1 finished job", level: "bad" });
  assert.deepEqual(containersSummary([], NOW), { text: "0 running", level: "ok" });
});

test("databasesSummary and dockerSummary", () => {
  assert.deepEqual(databasesSummary([{ bytes: 12_000_000 }, { bytes: 3_000_000 }]), { text: "2 databases -- 15.0 MB", level: "ok" });
  assert.deepEqual(dockerSummary(healthy().docker_df, undefined), { text: "4.5 GB in all -- build cache 1.5 GB", level: "ok" });
  assert.deepEqual(dockerSummary([{ type: "Images", size_bytes: 2e9 }], [{ level: "warn", key: "build-cache" }]), { text: "2.0 GB in all", level: "warn" });
});

test("backupsSummary and oldestBackupMs", () => {
  const fresh = { databases: [{ name: "a", at: new Date(NOW - 2 * H).toISOString() }, { name: "b", at: new Date(NOW - 5 * H).toISOString() }] };
  assert.equal(oldestBackupMs(fresh, NOW), 5 * H);
  assert.deepEqual(backupsSummary(fresh, NOW), { text: "2 databases -- oldest 5h 0m ago", level: "ok" });
  const late = { databases: [{ name: "a", at: new Date(NOW - 30 * H).toISOString() }], error: "pg_dump failed" };
  assert.deepEqual(backupsSummary(late, NOW), { text: "1 database -- oldest 1d 6h ago -- 1 overdue -- last run failed", level: "warn" });
  const none = { databases: [{ name: "a", at: null }] };
  assert.equal(oldestBackupMs(none, NOW), Infinity);
  assert.deepEqual(backupsSummary(none, NOW), { text: "1 database -- not all backed up yet -- 1 overdue", level: "warn" });
  assert.equal(oldestBackupMs({ databases: [] }, NOW), null);
});

test("actionsSummary", () => {
  assert.deepEqual(actionsSummary(null, "A1", 4), { text: "4 fixed jobs", level: "ok" });
  assert.deepEqual(actionsSummary({ server: "A2", label: "Deep clean" }, "A1", 4), { text: "4 fixed jobs", level: "ok" });
  assert.deepEqual(actionsSummary({ server: "A1", label: "Deep clean" }, "A1", 4), { text: "running: Deep clean", level: "ok" });
});

test("serverSummary: the overview facts", () => {
  const st = healthy({ backups: { databases: [{ name: "a", at: new Date(NOW - 3 * H).toISOString() }] } });
  const s = serverSummary(st, NOW);
  assert.equal(s.level, "ok");
  assert.deepEqual(s.problems, []);
  assert.deepEqual(s.facts, [
    { label: "Memory", value: "40%" },
    { label: "Disk", value: "31%" },
    { label: "Load", value: "0.4" },
    { label: "Containers", value: "2/2" },
    { label: "Sites up", value: "2/2" },
    { label: "Backup", value: "3h 0m" },
  ]);
  // no backups section (the A2): no backup fact
  assert.equal(serverSummary(healthy(), NOW).facts.some((f) => f.label === "Backup"), false);
  // a stopped container counts as expected but not running
  const down = serverSummary(healthy({ containers: [{ name: "api", state: "exited", exit_code: 1 }] }), NOW);
  assert.equal(down.level, "bad");
  assert.deepEqual(down.facts.find((f) => f.label === "Containers"), { label: "Containers", value: "0/1" });
  // no file yet
  const missing = serverSummary(null, NOW);
  assert.equal(missing.level, "bad");
  assert.deepEqual(missing.facts, []);
  assert.equal(missing.problems[0].key, "missing");
});

test("tabLevels: overview is the worst server, activity has no dot", () => {
  const warn = healthy({ disk: { used_pct: 85, free_gb: 10, total_gb: 96 } });
  assert.deepEqual(tabLevels([healthy(), warn], ["A1", "A2"], NOW), { activity: null, a1: "ok", a2: "warn", overview: "warn" });
  assert.deepEqual(tabLevels([null, healthy()], ["A1", "A2"], NOW), { activity: null, a1: "bad", a2: "ok", overview: "bad" });
});
