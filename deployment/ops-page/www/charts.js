// 24-hour graphs and site uptime for the ops page. Pure helpers (tested in test/charts.test.mjs) plus two small
// DOM builders that use createElementNS only (the page CSP allows no inline HTML or styles in markup).
// Input: status/history-<server>.json written by history.py:
//   { schema: 1, samples: [{ t: seconds, mem, disk, load, cpu, sites: { name: ms | null } }] }
// A site value of null means down; a missing sample (or a missing site key) means "no data", never down.

export const MAX_POINTS = 150;
export const SAMPLE_S = 60; // the collector runs once a minute

// samples -> [{ t, v }] for one field, in time order; samples without the field are left out.
export function series(samples, key) {
  const out = [];
  for (const s of samples || []) {
    const v = s?.[key];
    if (typeof s?.t === "number" && typeof v === "number" && Number.isFinite(v)) out.push({ t: s.t, v });
  }
  return out;
}

// Average the points into at most `buckets` equal time slices of [from, to]. A slice without points is a gap
// (v: null), so a stretch without reports shows as a break in the line, not as a slope.
export function downsample(points, from, to, buckets = MAX_POINTS) {
  const n = Math.max(1, Math.floor(buckets));
  const span = to - from;
  if (!(span > 0)) return [];
  const sum = new Array(n).fill(0);
  const count = new Array(n).fill(0);
  for (const p of points) {
    if (p.t < from || p.t > to || p.v == null) continue;
    const i = Math.min(n - 1, Math.floor(((p.t - from) / span) * n));
    sum[i] += p.v;
    count[i] += 1;
  }
  return sum.map((s, i) => ({ t: from + ((i + 0.5) * span) / n, v: count[i] ? s / count[i] : null }));
}

// Smallest, largest and latest value (null when there is no data).
export function stats(points) {
  const vals = points.filter((p) => p.v != null);
  if (!vals.length) return { min: null, max: null, last: null };
  let min = Infinity;
  let max = -Infinity;
  for (const p of vals) {
    if (p.v < min) min = p.v;
    if (p.v > max) max = p.v;
  }
  return { min, max, last: vals[vals.length - 1].v };
}

const r1 = (x) => Math.round(x * 10) / 10;

// Points -> SVG path strings in a width x height box (y grows downwards). Gaps start a new sub-path.
// line: the stroke; area: the same runs closed down to the bottom edge. yMin / yMax fix the scale.
export function sparkPaths(points, { from, to, width = 300, height = 60, yMin = 0, yMax = null } = {}) {
  const vals = points.filter((p) => p.v != null);
  if (!vals.length || !(to > from)) return { line: "", area: "" };
  let top = yMax ?? Math.max(...vals.map((p) => p.v));
  if (!(top > yMin)) top = yMin + 1;
  const x = (t) => r1(((t - from) / (to - from)) * width);
  const y = (v) => r1(height - ((Math.min(Math.max(v, yMin), top) - yMin) / (top - yMin)) * height);
  const runs = [];
  let run = [];
  for (const p of points) {
    if (p.v == null) {
      if (run.length) runs.push(run);
      run = [];
    } else run.push(p);
  }
  if (run.length) runs.push(run);
  const line = [];
  const area = [];
  for (const rn of runs) {
    // a run of one point is drawn as a short flat step so it stays visible
    const pts = rn.length === 1 ? [{ t: rn[0].t - (to - from) / 300, v: rn[0].v }, rn[0]] : rn;
    const seg = pts.map((p, i) => `${i ? "L" : "M"}${x(p.t)} ${y(p.v)}`).join("");
    line.push(seg);
    area.push(`${seg}L${x(pts[pts.length - 1].t)} ${height}L${x(pts[0].t)} ${height}Z`);
  }
  return { line: line.join(""), area: area.join("") };
}

// One site over [from, to]: minutes up / down / without data, and uptime % over the minutes with data.
export function uptime(samples, site, from, to, stepS = SAMPLE_S) {
  let up = 0;
  let down = 0;
  for (const s of samples || []) {
    if (typeof s?.t !== "number" || s.t < from || s.t > to || !s.sites || !(site in s.sites)) continue;
    if (s.sites[site] == null) down += 1;
    else up += 1;
  }
  const total = Math.max(up + down, Math.round((to - from) / stepS));
  const known = up + down;
  return { up, down, noData: total - known, pct: known ? (up * 100) / known : null };
}

// 100 -> "100%", 99.96 -> "99.9%" (never rounds up to 100 while there was a down minute), null -> "no data".
export function formatUptime(pct) {
  if (pct == null) return "no data";
  if (pct >= 100) return "100%";
  return `${(Math.floor(pct * 10) / 10).toFixed(1)}%`;
}

// Site names seen in the window, in first-seen order.
export function siteNames(samples) {
  const seen = new Set();
  for (const s of samples || []) for (const k of Object.keys(s?.sites || {})) seen.add(k);
  return [...seen];
}

// One site -> merged runs across [from, to] split into `segments` slices:
// "bad" if any minute in the slice was down, "ok" if it has data and none down, "none" without data.
export function timeline(samples, site, from, to, segments = 144) {
  const n = Math.max(1, Math.floor(segments));
  const span = to - from;
  if (!(span > 0)) return [];
  const lv = new Array(n).fill("none");
  for (const s of samples || []) {
    if (typeof s?.t !== "number" || s.t < from || s.t > to || !s.sites || !(site in s.sites)) continue;
    const i = Math.min(n - 1, Math.floor(((s.t - from) / span) * n));
    if (s.sites[site] == null) lv[i] = "bad";
    else if (lv[i] === "none") lv[i] = "ok";
  }
  const runs = [];
  lv.forEach((level, i) => {
    const last = runs[runs.length - 1];
    if (last && last.level === level) last.to = i + 1;
    else runs.push({ level, from: i, to: i + 1 });
  });
  return runs.map((r) => ({ level: r.level, start: r.from / n, end: r.to / n }));
}

// ---------- DOM ----------

const NS = "http://www.w3.org/2000/svg";

function svgEl(tag, attrs) {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

// A sparkline that stretches to its box (stroke width stays the same through vector-effect).
export function sparklineSvg(points, opts) {
  const width = 300;
  const height = 60;
  const { line, area } = sparkPaths(points, { ...opts, width, height });
  const svg = svgEl("svg", { viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: "none", class: "spark", "aria-hidden": "true" });
  if (opts.warnAt != null && opts.yMax != null && opts.warnAt <= opts.yMax) {
    const y = r1(height - ((opts.warnAt - (opts.yMin || 0)) / (opts.yMax - (opts.yMin || 0))) * height);
    svg.append(svgEl("line", { x1: 0, x2: width, y1: y, y2: y, class: "spark-limit", "vector-effect": "non-scaling-stroke" }));
  }
  if (area) svg.append(svgEl("path", { d: area, class: "spark-area" }));
  if (line) svg.append(svgEl("path", { d: line, class: "spark-line", "vector-effect": "non-scaling-stroke" }));
  return svg;
}

// Thin bar: green up, red down, grey no data.
export function timelineSvg(runs) {
  const svg = svgEl("svg", { viewBox: "0 0 1000 10", preserveAspectRatio: "none", class: "uptime-bar", "aria-hidden": "true" });
  for (const r of runs) {
    svg.append(svgEl("rect", { x: r1(r.start * 1000), y: 0, width: r1((r.end - r.start) * 1000), height: 10, class: `seg ${r.level}` }));
  }
  return svg;
}
