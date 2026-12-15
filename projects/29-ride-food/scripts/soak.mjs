// Unattended run (stage 4 done-criterion): starts the api in memory mode with the traffic simulator inside, runs every
// drill in rotation, and samples the ops health page the whole time. At the end it prints one summary and exits 1 if a
// drill did not recover, the simulator saw errors, or the queues did not drain.
//
//   node scripts/soak.mjs                      120 minutes, a drill every 10 minutes, SIM_RATE 0.25
//   SOAK_MINUTES=20 DRILL_EVERY_MIN=3 SOAK_RATE=1 node scripts/soak.mjs
//
// Needs the server built (npm run build, or the dev script once). Uses port 4295 unless SOAK_PORT says otherwise.
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const minutes = Number(process.env.SOAK_MINUTES ?? 120);
const drillEveryMs = Number(process.env.DRILL_EVERY_MIN ?? 10) * 60_000;
const rate = process.env.SOAK_RATE ?? "0.25";
const port = Number(process.env.SOAK_PORT ?? 4295);
const token = "soak-ops-token-0000000000";
const base = `http://127.0.0.1:${port}/api/v1/ops`;
const DRILLS = ["payments-slow", "payments-failing", "payments-down", "worker-kill", "courier-drop"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const api = spawn(process.execPath, ["server/dist/main-api.js"], {
  cwd: root,
  stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, PORT: String(port), OPS_TOKEN: token, SIMULATOR: "1", SIM_RATE: rate, DRILL_COOLDOWN_MS: "0", DATABASE_URL: "", REDIS_URL: "", PAYMENTS_URL: "" },
});
let errors = 0;
const errorLines = [];
const simWarnings = {};
let rest = "";
const onLine = (buf) => {
  const lines = (rest + String(buf)).split("\n");
  rest = lines.pop() ?? "";
  for (const line of lines) {
    if (line.includes('"msg":"simulator ') && line.includes('"level":"warn"')) {
      const { msg, what, code, error } = JSON.parse(line);
      const k = [msg, what, code ?? error].filter(Boolean).join(" / ");
      simWarnings[k] = (simWarnings[k] ?? 0) + 1;
    }
    if (!line.includes('"level":"error"')) continue;
    errors++;
    if (errorLines.length < 10) errorLines.push(line.slice(0, 300));
  }
};
api.stdout.on("data", onLine);
api.stderr.on("data", (d) => process.stderr.write(d));
let exited = null;
api.on("exit", (code) => (exited = code));

async function get(path) {
  const r = await fetch(`${base}${path}`, { headers: { "x-ops-token": token } });
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json();
}
async function post(path) {
  const r = await fetch(`${base}${path}`, { method: "POST", headers: { "x-ops-token": token } });
  return { status: r.status, body: await r.json() };
}

const samples = [];
const drills = [];
const t0 = Date.now();
const end = t0 + minutes * 60_000;
let nextDrill = t0 + Math.min(drillEveryMs, 3 * 60_000);
let drillIdx = 0;

try {
  for (let i = 0; i < 60; i++) {
    try {
      await get("/whoami");
      break;
    } catch {
      await sleep(500);
    }
  }
  console.log(`soak: ${minutes} min, SIM_RATE ${rate}, a drill every ${drillEveryMs / 60_000} min, api on :${port}`);
  while (Date.now() < end && exited === null) {
    const [health, sim] = await Promise.all([get("/health"), get("/simulator")]);
    const p = health.processes.find((x) => x.role === "api");
    samples.push({ at: Date.now(), cpuPct: p?.cpuPct ?? null, rssMb: p?.rssMb ?? null, lagMs: p?.loopLagMs ?? null, simErrors: sim.status?.totals.errors ?? null });
    if (Date.now() >= nextDrill) {
      const kind = DRILLS[drillIdx++ % DRILLS.length];
      const started = await post(`/drills/${kind}/run`);
      if (started.status !== 202) {
        drills.push({ kind, status: `refused ${started.status} ${started.body?.error?.code ?? ""}` });
      } else {
        let run = null;
        for (;;) {
          await sleep(3000);
          const v = await get("/drills");
          if (v.current?.id === started.body.id) continue;
          run = v.history.find((h) => h.id === started.body.id) ?? null;
          break;
        }
        const recover = run?.timeline.find((e) => e.kind === "recover");
        drills.push({ kind, status: run?.status ?? "lost", recoveredAfterRevertS: recover && run.revertedAt ? Math.round((recover.at - run.revertedAt) / 1000) : null });
        console.log(`  ${new Date().toISOString()} ${kind}: ${run?.status ?? "lost"}`);
      }
      nextDrill = Date.now() + drillEveryMs;
    }
    await sleep(30_000);
  }
  // settle, then the queues must be empty
  await sleep(20_000);
  const health = await get("/health");
  const overview = await get("/overview");
  const sim = await get("/simulator");
  const num = (xs) => xs.filter((x) => typeof x === "number");
  const avg = (xs) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null);
  const max = (xs) => (xs.length ? Math.max(...xs) : null);
  const summary = {
    minutes: Math.round((Date.now() - t0) / 60_000),
    apiExited: exited,
    apiErrorLogs: errors,
    simulator: sim.status?.totals ?? null,
    simWarnings,
    drills,
    cpuPct: { avg: avg(num(samples.map((s) => s.cpuPct))), max: max(num(samples.map((s) => s.cpuPct))) },
    rssMb: { first: samples[0]?.rssMb ?? null, last: samples.at(-1)?.rssMb ?? null, max: max(num(samples.map((s) => s.rssMb))) },
    loopLagMs: { avg: avg(num(samples.map((s) => s.lagMs))), max: max(num(samples.map((s) => s.lagMs))) },
    end: {
      outboxUnpublished: health.outbox.unpublished,
      streamLag: health.streams.reduce((a, s) => a + s.lag, 0),
      streamPending: health.streams.reduce((a, s) => a + s.pending, 0),
      dlqOpen: overview.counts.dlqOpen,
      sagasAttention: overview.counts.sagasAttention,
      breaker: health.payments.breaker,
    },
  };
  console.log(JSON.stringify(summary, null, 2));
  if (errorLines.length) console.log("first error log lines:\n" + errorLines.join("\n"));
  const ok =
    exited === null &&
    drills.length > 0 &&
    drills.every((d) => d.status === "recovered") &&
    (summary.simulator?.errors ?? 1) === 0 &&
    summary.end.outboxUnpublished === 0 &&
    summary.end.streamLag === 0 &&
    summary.end.dlqOpen === 0;
  console.log(ok ? "SOAK PASSED" : "SOAK FAILED");
  process.exitCode = ok ? 0 : 1;
} catch (e) {
  console.error(`soak aborted: ${e.message}`);
  process.exitCode = 1;
} finally {
  api.kill();
}
