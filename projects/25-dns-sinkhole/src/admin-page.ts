/**
 * Stage 3: the admin page, served as-is by src/admin.ts at GET /. Plain HTML + plain JS, no framework, no build
 * step, no external requests. Kept as a string in a .ts file so `npm run build` ships it inside dist/ with no
 * file-copy step and no path-relative-to-dist lookup to get wrong.
 *
 * Every value that came from the network (query names especially -- a DNS query name is arbitrary bytes from
 * whoever sent it) is put on the page with textContent, never innerHTML, so a query for "<script>..." is shown
 * as text, not run.
 */
export const ADMIN_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>DNS sinkhole</title>
<style>
  :root { --bg: #f6f7f9; --fg: #1d2330; --muted: #667085; --card: #fff; --line: #e3e6ec; --accent: #2457c5; --bad: #b42318; --ok: #067647; }
  @media (prefers-color-scheme: dark) { :root { --bg: #14171c; --fg: #e6e8ec; --muted: #98a2b3; --card: #1d2128; --line: #2c323c; --accent: #7aa2ff; --bad: #ff8a80; --ok: #6ce9a6; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 14px/1.45 system-ui, sans-serif; }
  main { max-width: 1100px; margin: 0 auto; padding: 16px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  h2 { font-size: 15px; margin: 0 0 8px; }
  .muted { color: var(--muted); }
  .grid { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); margin-top: 12px; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 12px; min-width: 0; }
  .tiles { display: grid; gap: 8px; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); }
  .tile b { display: block; font-size: 20px; }
  table { width: 100%; border-collapse: collapse; }
  td, th { text-align: left; padding: 3px 4px; border-bottom: 1px solid var(--line); vertical-align: top; }
  td.name { word-break: break-all; }
  button { font: inherit; padding: 3px 9px; border: 1px solid var(--line); border-radius: 5px; background: var(--card); color: var(--fg); cursor: pointer; }
  button.primary { background: var(--accent); color: #fff; border-color: var(--accent); }
  input, select { font: inherit; padding: 3px 6px; border: 1px solid var(--line); border-radius: 5px; background: var(--card); color: var(--fg); }
  .row { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
  .blocked { color: var(--bad); }
  .ok { color: var(--ok); }
  #msg { min-height: 1.4em; }
  .scroll { max-height: 420px; overflow: auto; }
</style>
</head>
<body>
<main>
  <h1>DNS sinkhole</h1>
  <div class="muted" id="since"></div>
  <div id="msg" class="muted"></div>

  <div class="card" style="margin-top:8px">
    <div class="row">
      <strong id="blocking"></strong>
      <button data-pause="5">Pause 5 min</button>
      <button data-pause="30">Pause 30 min</button>
      <button data-pause="60">Pause 1 h</button>
      <button id="resume">Resume blocking</button>
      <button id="refresh">Refresh blocklists now</button>
    </div>
  </div>

  <div class="grid">
    <div class="card"><h2>Totals</h2><div class="tiles" id="tiles"></div></div>
    <div class="card"><h2>Blocklist sources</h2><table id="sources"></table></div>
  </div>

  <div class="grid">
    <div class="card">
      <h2>My allow / block entries</h2>
      <form id="addForm" class="row">
        <input id="domain" placeholder="example.com" required>
        <select id="list"><option value="block">block</option><option value="allow">allow</option></select>
        <button class="primary" type="submit">Add</button>
      </form>
      <p class="muted">An entry covers the domain and every subdomain. Allow always wins over block.</p>
      <table id="userLists"></table>
    </div>
    <div class="card"><h2>Most blocked</h2><div class="scroll"><table id="top"></table></div></div>
  </div>

  <div class="card" style="margin-top:12px">
    <h2>Recent queries</h2>
    <div class="scroll"><table id="recent"></table></div>
  </div>
</main>
<script>
"use strict";
const TYPES = { 1: "A", 2: "NS", 5: "CNAME", 6: "SOA", 12: "PTR", 15: "MX", 16: "TXT", 28: "AAAA", 33: "SRV", 64: "SVCB", 65: "HTTPS" };
const $ = (id) => document.getElementById(id);
function el(tag, text, cls) { const e = document.createElement(tag); if (text !== undefined) e.textContent = String(text); if (cls) e.className = cls; return e; }
function btn(label, fn) { const b = el("button", label); b.type = "button"; b.addEventListener("click", fn); return b; }
function row(cells) { const tr = document.createElement("tr"); for (const c of cells) { const td = document.createElement("td"); if (c instanceof Node) td.appendChild(c); else td.textContent = String(c); tr.appendChild(td); } return tr; }
function say(text, bad) { const m = $("msg"); m.textContent = text; m.className = bad ? "blocked" : "muted"; }
const time = (t) => new Date(t).toLocaleString();

async function api(path, body) {
  const init = body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  const res = await fetch(path, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
  return data;
}

async function edit(list, action, domain) {
  try {
    const r = await api("/api/lists", { list, action, domain });
    say(r.changed ? ((action === "add" ? "added " : "removed ") + domain + " (" + list + ")") : (domain + " was already " + (action === "add" ? "on" : "not on") + " the " + list + " list"));
    await load();
  } catch (e) { say(e.message, true); }
}

async function load() {
  try {
    const [s, q, t, l] = await Promise.all([api("/api/status"), api("/api/queries?limit=200"), api("/api/top-blocked?limit=50"), api("/api/lists")]);
    $("since").textContent = "Counting since " + time(s.since) + " -- listening on " + s.listen.join(", ");
    $("blocking").textContent = s.pausedUntil ? ("Blocking PAUSED until " + time(s.pausedUntil)) : "Blocking is ON";
    $("blocking").className = s.pausedUntil ? "blocked" : "ok";
    const tiles = $("tiles"); tiles.replaceChildren();
    const pct = s.counters.total ? Math.round(100 * s.counters.blocked / s.counters.total) : 0;
    for (const [k, v] of [["queries", s.counters.total], ["blocked", s.counters.blocked], ["blocked %", pct + "%"], ["forwarded", s.counters.forwarded], ["from cache", s.counters.cached], ["allow overrides", s.counters.allowed], ["failed", s.counters.servfail], ["domains on list", s.blockListSize]]) {
      const d = el("div", undefined, "tile"); d.appendChild(el("b", v)); d.appendChild(el("span", k, "muted")); tiles.appendChild(d);
    }
    const src = $("sources"); src.replaceChildren(row(["source", "state", "domains"]));
    for (const x of s.sources) {
      const r = row([x.location, x.state + (x.lastError ? " -- " + x.lastError : ""), x.domains]);
      r.children[0].className = "name"; if (x.state !== "ok") r.children[1].className = "blocked"; src.appendChild(r);
    }
    const ul = $("userLists"); ul.replaceChildren();
    for (const list of ["allow", "block"]) for (const d of l[list]) {
      const r = row([list, d, btn("remove", () => edit(list, "remove", d))]); r.children[1].className = "name"; ul.appendChild(r);
    }
    if (!ul.children.length) ul.appendChild(row(["(none yet)"]));
    const top = $("top"); top.replaceChildren();
    for (const x of t.top) { const r = row([x.domain, x.count, btn("allow", () => edit("allow", "add", x.domain))]); r.children[0].className = "name"; top.appendChild(r); }
    if (!t.top.length) top.appendChild(row(["(nothing blocked yet)"]));
    const rec = $("recent"); rec.replaceChildren();
    for (const x of q.queries) {
      const action = x.outcome === "blocked" ? btn("allow", () => edit("allow", "add", x.name)) : btn("block", () => edit("block", "add", x.name));
      const r = row([new Date(x.t).toLocaleTimeString(), x.name, TYPES[x.type] || x.type, x.outcome + (x.allowed ? " (allowlist)" : "") + (x.paused ? " (paused)" : ""), action]);
      r.children[1].className = "name"; if (x.outcome === "blocked") r.children[3].className = "blocked"; rec.appendChild(r);
    }
  } catch (e) { say("cannot reach the sinkhole: " + e.message, true); }
}

for (const b of document.querySelectorAll("[data-pause]")) b.addEventListener("click", async () => {
  try { const r = await api("/api/pause", { minutes: Number(b.dataset.pause) }); say("paused until " + time(r.pausedUntil)); await load(); } catch (e) { say(e.message, true); }
});
$("resume").addEventListener("click", async () => { try { await api("/api/resume", {}); say("blocking resumed"); await load(); } catch (e) { say(e.message, true); } });
$("refresh").addEventListener("click", async () => {
  say("refreshing blocklists...");
  try { await api("/api/refresh", {}); say("blocklists refreshed"); await load(); } catch (e) { say(e.message, true); }
});
$("addForm").addEventListener("submit", (ev) => { ev.preventDefault(); const d = $("domain").value.trim(); if (d) edit($("list").value, "add", d).then(() => { $("domain").value = ""; }); });
load();
setInterval(load, 5000);
</script>
</body>
</html>
`;
