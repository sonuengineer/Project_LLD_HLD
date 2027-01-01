// 24-hour graphs: downsampling, uptime math (gaps are "no data", not down), SVG path output.
// Run: node --test deployment/ops-page/test/charts.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { series, downsample, stats, sparkPaths, uptime, formatUptime, siteNames, timeline, MAX_POINTS } from "../www/charts.js";

const T0 = 1_798_783_200;
const DAY = 86400;

function day(fn) {
  const out = [];
  for (let i = 0; i < 1440; i++) out.push(fn(T0 + i * 60, i));
  return out;
}

test("series picks one field and skips samples without it", () => {
  const s = series([{ t: 1, mem: 40 }, { t: 2 }, { t: 3, mem: null }, { t: 4, mem: 42 }], "mem");
  assert.deepEqual(s, [{ t: 1, v: 40 }, { t: 4, v: 42 }]);
  assert.deepEqual(series(null, "mem"), []);
});

test("a full day downsamples to at most 150 points, averaged", () => {
  const pts = series(day((t, i) => ({ t, load: i % 2 })), "load");
  const ds = downsample(pts, T0, T0 + DAY);
  assert.equal(ds.length, MAX_POINTS);
  assert.ok(ds.every((p) => p.v != null && Math.abs(p.v - 0.5) < 0.1));
  assert.ok(ds[0].t > T0 && ds[ds.length - 1].t < T0 + DAY);
});

test("a stretch without reports becomes gaps, not values", () => {
  const pts = series(day((t, i) => (i >= 600 && i < 900 ? { t } : { t, mem: 50 })), "mem");
  const ds = downsample(pts, T0, T0 + DAY, 24); // one bucket per hour
  assert.deepEqual(ds.map((p) => (p.v == null ? "-" : "x")).join(""), "xxxxxxxxxx-----xxxxxxxxx");
});

test("downsample ignores points outside the window and a bad window", () => {
  const ds = downsample([{ t: T0 - 10, v: 9 }, { t: T0 + 10, v: 1 }], T0, T0 + 100, 2);
  assert.deepEqual(ds.map((p) => p.v), [1, null]);
  assert.deepEqual(downsample([{ t: 1, v: 1 }], 10, 10), []);
});

test("stats: min, max, last value", () => {
  assert.deepEqual(stats([{ t: 1, v: 3 }, { t: 2, v: null }, { t: 3, v: 1 }, { t: 4, v: 2 }]), { min: 1, max: 3, last: 2 });
  assert.deepEqual(stats([{ t: 1, v: null }]), { min: null, max: null, last: null });
});

test("sparkPaths: scaled path, area closed to the bottom", () => {
  const { line, area } = sparkPaths([{ t: 0, v: 0 }, { t: 50, v: 50 }, { t: 100, v: 100 }], { from: 0, to: 100, width: 100, height: 50, yMax: 100 });
  assert.equal(line, "M0 50L50 25L100 0");
  assert.equal(area, "M0 50L50 25L100 0L100 50L0 50Z");
});

test("sparkPaths: a gap starts a new sub-path; values are clamped to the scale", () => {
  const pts = [{ t: 0, v: 10 }, { t: 10, v: 10 }, { t: 20, v: null }, { t: 30, v: 200 }, { t: 40, v: -5 }];
  const { line } = sparkPaths(pts, { from: 0, to: 40, width: 40, height: 10, yMax: 100 });
  assert.equal(line, "M0 9L10 9M30 0L40 10");
  assert.equal((line.match(/M/g) || []).length, 2);
});

test("sparkPaths: empty input, flat line, and a lone point stays visible", () => {
  assert.deepEqual(sparkPaths([], { from: 0, to: 10 }), { line: "", area: "" });
  const flat = sparkPaths([{ t: 0, v: 0 }, { t: 10, v: 0 }], { from: 0, to: 10, width: 10, height: 10 });
  assert.equal(flat.line, "M0 10L10 10");
  const lone = sparkPaths([{ t: 5, v: 1 }], { from: 0, to: 10, width: 300, height: 10 });
  assert.match(lone.line, /^M[\d.]+ 0L150 0$/);
  assert.doesNotMatch(lone.line + flat.line, /NaN|Infinity/);
});

test("uptime: down minutes over minutes with data", () => {
  const samples = day((t, i) => ({ t, sites: { Shop: i < 2 ? null : 120 } }));
  const u = uptime(samples, "Shop", T0, T0 + DAY - 60);
  assert.equal(u.up, 1438);
  assert.equal(u.down, 2);
  assert.equal(u.noData, 0);
  assert.ok(Math.abs(u.pct - (1438 * 100) / 1440) < 1e-9);
  assert.equal(formatUptime(u.pct), "99.8%");
});

test("uptime: a gap in the data is no data, not down", () => {
  const samples = day((t, i) => (i < 720 ? { t, sites: { Shop: 100 } } : null)).filter(Boolean);
  const u = uptime(samples, "Shop", T0, T0 + DAY);
  assert.equal(u.down, 0);
  assert.equal(u.pct, 100);
  assert.equal(u.noData, 1440 - 720);
  // a sample without that site (site added later) is also no data
  const v = uptime([{ t: T0, sites: {} }, { t: T0 + 60, sites: { Shop: null } }], "Shop", T0, T0 + 120);
  assert.deepEqual([v.up, v.down, v.noData, v.pct], [0, 1, 1, 0]);
  assert.equal(uptime([], "Shop", T0, T0 + DAY).pct, null);
});

test("formatUptime never shows 100% while there was a down minute", () => {
  assert.equal(formatUptime(100), "100%");
  assert.equal(formatUptime(99.96), "99.9%");
  assert.equal(formatUptime(0), "0.0%");
  assert.equal(formatUptime(null), "no data");
});

test("siteNames keeps first-seen order", () => {
  assert.deepEqual(siteNames([{ sites: { B: 1 } }, { sites: { A: null, B: 2 } }, {}]), ["B", "A"]);
});

test("timeline: merged runs of ok / bad / none across the window", () => {
  const samples = [];
  for (let i = 0; i < 40; i++) samples.push({ t: T0 + i * 60, sites: { Shop: i === 15 ? null : 90 } });
  const runs = timeline(samples, "Shop", T0, T0 + 60 * 60, 6); // six 10-minute slices, last 20 min no data
  assert.deepEqual(runs.map((r) => r.level), ["ok", "bad", "ok", "none"]);
  assert.deepEqual(runs.map((r) => [r.start, r.end].map((x) => Math.round(x * 6))), [[0, 1], [1, 2], [2, 4], [4, 6]]);
  assert.deepEqual(timeline([], "Shop", T0, T0 + 60, 3), [{ level: "none", start: 0, end: 1 }]);
});
