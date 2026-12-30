// The api process: HTTP api, the realtime WebSocket endpoint, the dispatcher and the surge recompute. Stage 3:
// with ROLES=all (the default, and always in memory mode) it also runs the worker role in-process -- outbox relay,
// stream consumers (payment sagas, notifications, menu cache / search) and the sweeps. In the split deployment
// (DATABASE_URL + REDIS_URL, ROLES=api) main-worker.ts runs those and the bus carries notices over Redis.
// Stage 4: a heartbeat for the ops health page, the drill runner's tick, an in-process supervisor that restarts the
// worker role after the worker-kill drill, and (SIMULATOR=1) the traffic simulator against this process's own port.
import { boot } from "./boot.js";
import { createApp } from "./app.js";
import { RealtimeServer, clientAddress, topicAuthorizer } from "./modules/realtime/index.js";
import { addressMatcher } from "./platform/guest-gate.js";
import { startHeartbeat } from "./platform/metrics.js";
import { Simulator } from "./simulator/simulator.js";
import { WorkerRole } from "./worker.js";

const { config, system, s3, sim, close } = await boot("mirvo-api");

const app = createApp({ ...system, ...s3.appDeps, staticDir: config.staticDir, trustProxy: config.trustProxy });
const server = app.listen(config.port, config.host, () => {
  system.log({
    level: "info",
    msg: "mirvo api listening",
    url: `http://${config.host}:${config.port}`,
    store: config.databaseUrl ? "postgres" : "memory",
    redis: config.redisUrl !== null,
    payments: config.paymentsUrl ?? "fake",
    roles: config.roles,
    static: config.staticDir ?? null,
    simulator: config.simulator,
  });
});

// the WebSocket counts the same visitor address as req.ip (Express's compiled trust rule) and exempts the same
// ranges as the guest caps (the simulator's network)
const trust = app.get("trust proxy fn") as (addr: string, hop: number) => boolean;
const wsExempt = addressMatcher(config.guestLimits.exempt);
const realtime = new RealtimeServer(
  {
    authenticate: system.identity.authenticate,
    authorize: topicAuthorizer({
      canFollowTrip: (a, id) => system.rides.canFollow(a, id),
      canFollowOrder: (a, id) => system.food.canFollow(a, id),
    }),
    bus: system.bus,
    locations: { ingestLocation: (id, p) => system.dispatch.ingestLocation(id, p), touch: (id, now) => system.fleet.touch(id, now) },
    clock: system.clock,
    log: system.log,
    addressOf: (req) => {
      const ip = clientAddress(req, trust);
      return wsExempt(ip) ? null : ip;
    },
  },
  { maxPerAddress: config.wsPerAddress },
);
realtime.attach(server);

const every = (ms: number, fn: () => Promise<unknown> | void) =>
  setInterval(() => {
    Promise.resolve()
      .then(fn)
      .catch((e: unknown) => system.log({ level: "error", msg: "timer task failed", error: (e as Error).message }));
  }, ms);

// The dispatcher keeps worker presence in this process's fleet (fed by the WebSockets), so it runs here.
const timers = [
  every(config.dispatchTickMs, () => system.dispatcher.tick()),
  every(config.surgeTickMs, () => system.recomputeSurge()),
  every(2000, () => s3.drills.tick()),
];
s3.hooks.heartbeat = startHeartbeat(s3.processes, "api");

// The in-process worker role. The worker-kill drill stops it abruptly (no drain) and a supervisor starts a fresh one
// (new consumer name, so its pending entries are claimed like a crashed process's) after WORKER_RESTART_MS.
const runWorker = config.roles === "all" || !config.databaseUrl;
const WORKER_RESTART_MS = 5000;
let worker: WorkerRole | null = null;
let workerStartedAt: number | null = null;
let generation = 0;
async function startWorker() {
  generation++;
  const w = new WorkerRole(system, s3.consumers, { consumerName: `api-${process.pid}-${generation}`, pollMs: config.pollMs, sweepMs: config.tickMs, notifications: s3.inboxStore });
  await w.start();
  worker = w;
  workerStartedAt = system.clock.now();
  if (generation > 1) system.log({ level: "warn", msg: "supervisor restarted the worker role", generation });
}
if (runWorker) {
  await startWorker();
  s3.hooks.localWorkerStartedAt = () => workerStartedAt;
  s3.hooks.killWorker = async () => {
    const w = worker;
    if (!w) throw new Error("the worker role is already down");
    worker = null;
    workerStartedAt = null;
    system.log({ level: "warn", msg: "drill: worker role killed" });
    void w.stop().catch(() => undefined);
    setTimeout(() => void startWorker().catch((e: unknown) => system.log({ level: "error", msg: "worker restart failed", error: (e as Error).message })), WORKER_RESTART_MS);
  };
}

// SIMULATOR=1: synthetic traffic through this process's own public API (memory-mode demo; main-simulator.ts is the
// separate process for the split deployment).
let simulator: Simulator | null = null;
if (config.simulator && sim) {
  server.once("listening", () => {
    simulator = new Simulator({
      apiUrl: `http://127.0.0.1:${config.port}`,
      control: sim,
      log: system.log,
      config: {
        seed: config.sim.seed,
        driversPerCity: config.sim.driversPerCity,
        couriersPerCity: config.sim.couriersPerCity,
        kitchensPerCity: config.sim.kitchensPerCity,
      },
    });
    void simulator.start().catch((e: unknown) => system.log({ level: "error", msg: "simulator failed to start", error: (e as Error).message }));
  });
}

function shutdown(signal: string) {
  system.log({ level: "info", msg: "shutting down", signal });
  for (const t of timers) clearInterval(t);
  s3.hooks.heartbeat?.stop();
  void simulator?.stop();
  void realtime.close();
  server.close(() => {
    void (worker?.stop() ?? Promise.resolve()).then(() => close()).finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
