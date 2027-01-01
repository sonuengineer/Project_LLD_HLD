// Ops page: reads status/a1.json and status/a2.json every 30 s and draws one card per server.
// Read-only. Every value goes in with textContent, never as HTML.
import { evaluate, containerLevel, isFinishedJob, siteLevel, formatBytes, formatDuration, formatAge } from "./rules.js";

const SERVERS = [
  { id: "a1", file: "status/a1.json" },
  { id: "a2", file: "status/a2.json" },
];
const REFRESH_MS = 30000;
const LEVEL_TEXT = { ok: "All good", warn: "Take a look", bad: "Problem" };

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else node.setAttribute(k, v);
  }
  for (const c of children) {
    if (c == null || c === false) continue;
    node.append(c instanceof Node ? c : String(c));
  }
  return node;
}

const dot = (level) => el("span", { class: `dot ${level}`, "aria-hidden": "true" });

function bar(pct, level) {
  const b = el("div", { class: "bar" });
  const fill = el("div", { class: `fill ${level}` });
  fill.style.width = `${Math.min(100, Math.max(0, pct))}%`;
  b.append(fill);
  return b;
}

function tile(label, value, sub, pct, level) {
  return el(
    "div",
    { class: "tile" },
    el("div", { class: "tile-label" }, label),
    el("div", { class: "tile-value" }, value),
    sub ? el("div", { class: "tile-sub" }, sub) : null,
    pct != null ? bar(pct, level) : null,
  );
}

function section(title, ...body) {
  return el("section", { class: "block" }, el("h3", {}, title), ...body);
}

function serverCard(id, st, nowMs) {
  const verdict = evaluate(st, nowMs);
  const card = el("article", { class: `card ${verdict.level}`, id: `card-${id}` });

  const name = st ? st.server : id.toUpperCase();
  const head = el(
    "header",
    { class: "card-head" },
    el("div", {}, el("h2", {}, name), el("div", { class: "muted" }, st ? st.label : "")),
    el("span", { class: `pill ${verdict.level}` }, dot(verdict.level), LEVEL_TEXT[verdict.level]),
  );
  card.append(head);

  if (st) {
    card.append(
      el(
        "div",
        { class: "muted small" },
        `Report ${formatAge(nowMs - st.collected_at_ms)} -- up ${formatDuration(st.uptime_s)} -- collected in ${st.duration_ms} ms`,
      ),
    );
  }

  if (verdict.problems.length) {
    card.append(
      el("ul", { class: "problems" }, ...verdict.problems.map((p) => el("li", { class: p.level }, dot(p.level), p.text))),
    );
  }
  if (!st) return card;

  const tiles = el("div", { class: "tiles" });
  if (st.memory) {
    const usedPct = 100 - (st.memory.available_mb * 100) / st.memory.total_mb;
    const lvl = usedPct > 95 ? "bad" : usedPct > 90 ? "warn" : "ok";
    tiles.append(
      tile(
        "Memory",
        `${Math.round(usedPct)}%`,
        `${(st.memory.available_mb / 1024).toFixed(1)} of ${(st.memory.total_mb / 1024).toFixed(1)} GB free`,
        usedPct,
        lvl,
      ),
    );
  }
  if (st.disk) {
    const lvl = st.disk.used_pct >= 90 ? "bad" : st.disk.used_pct >= 80 ? "warn" : "ok";
    tiles.append(tile("Disk", `${st.disk.used_pct}%`, `${st.disk.free_gb} of ${st.disk.total_gb} GB free`, st.disk.used_pct, lvl));
  }
  if (st.load) {
    const pct = (st.load[1] / (st.cpus || 1)) * 50; // 2 per CPU fills the bar
    tiles.append(tile("Load (5 min)", st.load[1], `${st.cpus} CPUs -- 1 min ${st.load[0]}`, pct, pct > 100 ? "warn" : "ok"));
  }
  const cache = (st.docker_df || []).find((r) => r.type === "Build Cache");
  if (cache) {
    tiles.append(tile("Build cache", formatBytes(cache.size_bytes), `${formatBytes(cache.reclaimable_bytes)} can be freed`));
  }
  card.append(tiles);

  if (st.sites?.length) {
    card.append(
      section(
        "Sites",
        el(
          "ul",
          { class: "rows" },
          ...st.sites.map((s) =>
            el(
              "li",
              {},
              dot(siteLevel(s)),
              el("span", { class: "grow" }, s.name),
              el("span", { class: "muted" }, s.status ?? "error"),
              el("span", { class: "num" }, `${s.ms} ms`),
            ),
          ),
        ),
      ),
    );
  }

  if (st.containers?.length) {
    const running = st.containers.filter((c) => c.state === "running").length;
    const jobs = st.containers.filter(isFinishedJob).length;
    const table = el(
      "table",
      {},
      el(
        "thead",
        {},
        el("tr", {}, el("th", {}, "Container"), el("th", {}, "Up since"), el("th", { class: "num" }, "Memory"), el("th", { class: "num" }, "CPU")),
      ),
      el(
        "tbody",
        {},
        ...st.containers.map((c) => {
          const lvl = containerLevel(c, nowMs);
          const started = Date.parse(c.started_at || "");
          const up =
            c.state === "running" && !Number.isNaN(started)
              ? formatDuration(Math.round((nowMs - started) / 1000))
              : isFinishedJob(c)
                ? "done (job)"
                : c.state;
          return el(
            "tr",
            {},
            el(
              "td",
              {},
              dot(lvl),
              el("span", { class: "cname" }, c.name),
              c.health ? el("span", { class: "tag" }, c.health) : null,
              c.restarts ? el("span", { class: "tag warn" }, `${c.restarts} restarts`) : null,
            ),
            el("td", {}, up),
            el("td", { class: "num", title: c.mem_usage || "" }, c.mem_pct != null ? `${c.mem_pct}%` : "-"),
            el("td", { class: "num" }, c.cpu_pct != null ? `${c.cpu_pct}%` : "-"),
          );
        }),
      ),
    );
    const jobText = jobs ? `, ${jobs} finished jobs` : "";
    card.append(section(`Containers (${running} running${jobText})`, el("div", { class: "scroll" }, table)));
  }

  if (st.databases?.length) {
    card.append(
      section(
        "Databases",
        el(
          "ul",
          { class: "rows" },
          ...st.databases.map((d) =>
            el("li", {}, el("span", { class: "grow" }, d.name), el("span", { class: "muted" }, d.container), el("span", { class: "num" }, formatBytes(d.bytes))),
          ),
        ),
      ),
    );
  }

  if (st.docker_df?.length) {
    card.append(
      section(
        "Docker disk",
        el(
          "ul",
          { class: "rows" },
          ...st.docker_df.map((r) =>
            el(
              "li",
              {},
              el("span", { class: "grow" }, r.type),
              el("span", { class: "muted" }, `${r.active}/${r.total} in use`),
              el("span", { class: "num" }, formatBytes(r.size_bytes)),
            ),
          ),
        ),
      ),
    );
  }
  return card;
}

async function load(file) {
  try {
    const res = await fetch(file, { cache: "no-store" });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

let timer = null;

async function refresh() {
  const btn = document.getElementById("refresh");
  btn.disabled = true;
  const results = await Promise.all(SERVERS.map((s) => load(s.file)));
  const nowMs = Date.now();
  const main = document.getElementById("servers");
  main.replaceChildren(...SERVERS.map((s, i) => serverCard(s.id, results[i], nowMs)));

  const levels = SERVERS.map((s, i) => evaluate(results[i], nowMs).level);
  const overall = levels.includes("bad") ? "bad" : levels.includes("warn") ? "warn" : "ok";
  const summary = document.getElementById("summary");
  summary.className = `summary ${overall}`;
  summary.replaceChildren(
    ...SERVERS.map((s, i) => el("a", { href: `#card-${s.id}`, class: `pill ${levels[i]}` }, dot(levels[i]), s.id.toUpperCase())),
  );
  document.getElementById("updated").textContent = `Checked ${new Date(nowMs).toLocaleTimeString()}`;
  document.title = `${overall === "ok" ? "OK" : overall === "warn" ? "Look" : "PROBLEM"} -- Servers`;
  btn.disabled = false;

  clearTimeout(timer);
  timer = setTimeout(refresh, REFRESH_MS);
}

document.getElementById("refresh").addEventListener("click", refresh);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") refresh();
});
refresh();
