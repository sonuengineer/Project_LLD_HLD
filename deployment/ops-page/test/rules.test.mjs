// Ops page rules: which readings are fine, worth a look, or a problem.
// Run: node --test deployment/ops-page/test/rules.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { evaluate, containerLevel, isFinishedJob, siteLevel, backupLevel, certLevel, formatBytes, formatDuration, formatAge } from "../www/rules.js";

const NOW = Date.parse("2027-01-01T06:00:00Z");

function healthy(overrides = {}) {
  return {
    schema: 1,
    server: "A1",
    collected_at_ms: NOW - 20_000,
    uptime_s: 86400 * 3,
    cpus: 2,
    load: [0.3, 0.4, 0.5],
    memory: { total_mb: 11925, available_mb: 8855 },
    disk: { used_pct: 20, free_gb: 78, total_gb: 96 },
    containers: [
      { name: "api", state: "running", health: "healthy", restarts: 0, started_at: "2026-12-30T00:00:00Z", mem_pct: 30 },
    ],
    docker_df: [{ type: "Build Cache", size_bytes: 1_594_000_000, reclaimable_bytes: 0 }],
    sites: [{ name: "NeoCBS", status: 200, ms: 290, error: null }],
    databases: [],
    errors: [],
    ...overrides,
  };
}

test("a healthy server has no problems", () => {
  assert.deepEqual(evaluate(healthy(), NOW), { level: "ok", problems: [] });
});

test("a missing file is a problem", () => {
  assert.equal(evaluate(null, NOW).level, "bad");
});

test("a report older than 3 minutes is a problem", () => {
  const r = evaluate(healthy({ collected_at_ms: NOW - 181_000 }), NOW);
  assert.equal(r.level, "bad");
  assert.match(r.problems[0].text, /No report for 3 min/);
  assert.equal(evaluate(healthy({ collected_at_ms: NOW - 179_000 }), NOW).level, "ok");
});

test("disk at 80 % is a warning and at 90 % a problem", () => {
  assert.equal(evaluate(healthy({ disk: { used_pct: 79.9 } }), NOW).level, "ok");
  assert.equal(evaluate(healthy({ disk: { used_pct: 80 } }), NOW).level, "warn");
  assert.equal(evaluate(healthy({ disk: { used_pct: 90 } }), NOW).level, "bad");
});

test("free memory under 10 % warns, under 5 % is a problem", () => {
  assert.equal(evaluate(healthy({ memory: { total_mb: 1000, available_mb: 100 } }), NOW).level, "ok");
  assert.equal(evaluate(healthy({ memory: { total_mb: 1000, available_mb: 99 } }), NOW).level, "warn");
  assert.equal(evaluate(healthy({ memory: { total_mb: 1000, available_mb: 49 } }), NOW).level, "bad");
});

test("load above 2 per CPU (5 minute average) warns", () => {
  assert.equal(evaluate(healthy({ load: [9, 4, 1] }), NOW).level, "ok");
  assert.equal(evaluate(healthy({ load: [9, 4.1, 1] }), NOW).level, "warn");
});

test("containers: stopped or unhealthy is a problem, starting or near its memory limit warns", () => {
  const base = { state: "running", health: null, restarts: 0, started_at: "2026-12-30T00:00:00Z", mem_pct: 10 };
  assert.equal(containerLevel(base, NOW), "ok");
  assert.equal(containerLevel({ ...base, state: "exited" }, NOW), "bad");
  assert.equal(containerLevel({ ...base, health: "unhealthy" }, NOW), "bad");
  assert.equal(containerLevel({ ...base, health: "starting" }, NOW), "warn");
  assert.equal(containerLevel({ ...base, mem_pct: 89.9 }, NOW), "ok");
  assert.equal(containerLevel({ ...base, mem_pct: 90 }, NOW), "warn");
});

test("a container that restarted by itself within the hour warns; a fresh deploy does not", () => {
  const recent = new Date(NOW - 10 * 60_000).toISOString();
  const base = { state: "running", health: "healthy", mem_pct: 10 };
  assert.equal(containerLevel({ ...base, restarts: 2, started_at: recent }, NOW), "warn");
  assert.equal(containerLevel({ ...base, restarts: 0, started_at: recent }, NOW), "ok");
  assert.equal(containerLevel({ ...base, restarts: 2, started_at: "2026-12-30T00:00:00Z" }, NOW), "ok");
});

test("the problem text says why the container was flagged", () => {
  const r = evaluate(
    healthy({
      containers: [
        { name: "pg", state: "running", health: "healthy", restarts: 0, started_at: "2026-12-30T00:00:00Z", mem_pct: 92 },
        { name: "old", state: "exited", exit_code: 1, health: null, restarts: 0 },
      ],
    }),
    NOW,
  );
  assert.deepEqual(
    r.problems.map((p) => [p.level, p.text]),
    [
      ["warn", "pg: memory 92% of limit"],
      ["bad", "old: exited (code 1)"],
    ],
  );
  assert.equal(r.level, "bad");
});

test("a one-off job that finished with code 0 is fine; any other stop is a problem", () => {
  const job = { name: "migrate", state: "exited", exit_code: 0, health: null, restarts: 0 };
  assert.equal(isFinishedJob(job), true);
  assert.equal(containerLevel(job, NOW), "ok");
  assert.equal(containerLevel({ ...job, exit_code: 137 }, NOW), "bad");
  assert.equal(containerLevel({ ...job, state: "created", exit_code: null }, NOW), "bad");
  assert.equal(evaluate(healthy({ containers: [job] }), NOW).level, "ok");
});

test("sites: 4xx, 5xx or no answer is down; over 3 s is slow", () => {
  assert.equal(siteLevel({ status: 200, ms: 3000 }), "ok");
  assert.equal(siteLevel({ status: 301, ms: 100 }), "ok");
  assert.equal(siteLevel({ status: 200, ms: 3001 }), "warn");
  assert.equal(siteLevel({ status: 404, ms: 50 }), "bad");
  assert.equal(siteLevel({ status: 502, ms: 50 }), "bad");
  assert.equal(siteLevel({ status: null, ms: 10000, error: "URLError: timed out" }), "bad");
  const r = evaluate(healthy({ sites: [{ name: "Voice", status: 502, ms: 40, error: null }] }), NOW);
  assert.deepEqual(r.problems, [{ level: "bad", key: "site:Voice", text: "Voice down (502)" }]);
});

test("a build cache of 5 GB or more warns", () => {
  const at = (b) => evaluate(healthy({ docker_df: [{ type: "Build Cache", size_bytes: b }] }), NOW).level;
  assert.equal(at(4_999_999_999), "ok");
  assert.equal(at(5_000_000_000), "warn");
});

test("collector errors are shown as warnings", () => {
  const r = evaluate(healthy({ errors: ["pull a2.json: URLError: timed out"] }), NOW);
  assert.deepEqual(r.problems, [
    { level: "warn", key: "collector:pull a2.json", text: "Collector: pull a2.json: URLError: timed out" },
  ]);
});

test("backups: over 26 h old or missing warns, over 50 h is a problem, a failed run warns", () => {
  const at = (h) => new Date(NOW - h * 3600_000).toISOString();
  assert.equal(backupLevel({ at: at(26) }, NOW), "ok");
  assert.equal(backupLevel({ at: at(26.01) }, NOW), "warn");
  assert.equal(backupLevel({ at: at(50.01) }, NOW), "bad");
  assert.equal(backupLevel({ at: null }, NOW), "warn");
  const r = evaluate(
    healthy({ backups: { error: "payments: pg_dump exit 1", databases: [{ name: "mirvo", at: at(30) }, { name: "payments", at: null }] } }),
    NOW,
  );
  assert.deepEqual(
    r.problems.map((p) => [p.level, p.text]),
    [
      ["warn", "Backup of mirvo is 30 h old"],
      ["warn", "No backup of payments yet"],
      ["warn", "Last backup run failed: payments: pg_dump exit 1"],
    ],
  );
});

test("certificates: under 14 days left warns, under 5 is a problem, no number is no verdict", () => {
  assert.equal(certLevel(62), "ok");
  assert.equal(certLevel(14), "ok");
  assert.equal(certLevel(13.9), "warn");
  assert.equal(certLevel(5), "warn");
  assert.equal(certLevel(4.99), "bad");
  assert.equal(certLevel(-1), "bad");
  assert.equal(certLevel(null), null);
  assert.equal(certLevel(undefined), null);
  const text = (days) =>
    evaluate(healthy({ sites: [{ name: "Shop", status: 200, ms: 5, error: null, cert_host: "shop.test", cert_days: days }] }), NOW).problems.map((p) => p.text);
  assert.deepEqual(text(9.7), ["Certificate for shop.test expires in 9 days"]);
  assert.deepEqual(text(1.2), ["Certificate for shop.test expires in 1 day"]);
  assert.deepEqual(text(0.4), ["Certificate for shop.test expires within a day"]);
  assert.deepEqual(text(-2), ["Certificate for shop.test has expired"]);
});

test("the worst problem decides the level", () => {
  const r = evaluate(healthy({ disk: { used_pct: 85 }, sites: [{ name: "X", status: 500, ms: 1 }] }), NOW);
  assert.equal(r.level, "bad");
  assert.equal(r.problems.length, 2);
});

test("formatting", () => {
  assert.equal(formatBytes(null), "-");
  assert.equal(formatBytes(999), "999 B");
  assert.equal(formatBytes(1_594_000_000), "1.6 GB");
  assert.equal(formatBytes(553_000_000), "553 MB");
  assert.equal(formatDuration(59), "0m");
  assert.equal(formatDuration(3 * 3600 + 5 * 60), "3h 5m");
  assert.equal(formatDuration(86400 * 14 + 3600), "14d 1h");
  assert.equal(formatAge(20_000), "20 s ago");
  assert.equal(formatAge(5 * 60_000), "5m ago");
});

// The same cases run against rules.py (test/test_rules.py): both engines must agree.
const shared = JSON.parse(readFileSync(new URL("./fixtures/rules-cases.json", import.meta.url), "utf8"));
for (const c of shared.cases) {
  test(`shared case: ${c.name}`, () => {
    const r = evaluate(c.status, c.now_ms);
    assert.equal(r.level, c.level);
    assert.deepEqual(
      r.problems.map((p) => [p.level, p.key]),
      c.problems,
    );
  });
}
