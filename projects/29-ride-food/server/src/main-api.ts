// The api process: HTTP api, the realtime WebSocket endpoint, the dispatcher and the surge recompute. Stage 3:
// with ROLES=all (the default, and always in memory mode) it also runs the worker role in-process -- outbox relay,
// stream consumers (payment sagas, notifications, menu cache / search) and the sweeps. In the split deployment
// (DATABASE_URL + REDIS_URL, ROLES=api) main-worker.ts runs those and the bus carries notices over Redis.
import { boot } from "./boot.js";
import { createApp } from "./app.js";
import { RealtimeServer, topicAuthorizer } from "./modules/realtime/index.js";
import { WorkerRole } from "./worker.js";

const { config, system, s3, close } = await boot("mirvo-api");

const app = createApp({ ...system, ...s3.appDeps, staticDir: config.staticDir });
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
  });
});

const realtime = new RealtimeServer({
  authenticate: system.identity.authenticate,
  authorize: topicAuthorizer({
    canFollowTrip: (a, id) => system.rides.canFollow(a, id),
    canFollowOrder: (a, id) => system.food.canFollow(a, id),
  }),
  bus: system.bus,
  locations: { ingestLocation: (id, p) => system.dispatch.ingestLocation(id, p), touch: (id, now) => system.fleet.touch(id, now) },
  clock: system.clock,
  log: system.log,
});
realtime.attach(server);

const every = (ms: number, fn: () => Promise<unknown> | void) =>
  setInterval(() => {
    Promise.resolve()
      .then(fn)
      .catch((e: unknown) => system.log({ level: "error", msg: "timer task failed", error: (e as Error).message }));
  }, ms);

// The dispatcher keeps worker presence in this process's fleet (fed by the WebSockets), so it runs here.
const timers = [every(config.dispatchTickMs, () => system.dispatcher.tick()), every(config.surgeTickMs, () => system.recomputeSurge())];

const runWorker = config.roles === "all" || !config.databaseUrl;
const worker = runWorker ? new WorkerRole(system, s3.consumers, { consumerName: `api-${process.pid}`, pollMs: config.pollMs, sweepMs: config.tickMs }) : null;
await worker?.start();

function shutdown(signal: string) {
  system.log({ level: "info", msg: "shutting down", signal });
  for (const t of timers) clearInterval(t);
  void realtime.close();
  server.close(() => {
    void (worker?.stop() ?? Promise.resolve()).then(() => close()).finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
