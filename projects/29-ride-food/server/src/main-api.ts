// The api process. Stage 2 still runs every role here: HTTP api, the realtime WebSocket endpoint, the dispatcher,
// the order and trip workflows and the surge recompute, each on its own timer (stage 3 moves the timers to a worker
// process and the realtime role to its own process behind Redis). DATABASE_URL set -> Postgres; unset -> memory.
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { memorySystem, postgresSystem } from "./compose.js";
import { RealtimeServer, topicAuthorizer } from "./modules/realtime/index.js";

const config = loadConfig();
const opts = { timings: config.timings, quoteSecret: config.quoteSecret };
const system = config.databaseUrl ? await postgresSystem(config.databaseUrl, opts) : memorySystem(opts);

const app = createApp({ ...system, staticDir: config.staticDir });
const server = app.listen(config.port, config.host, () => {
  system.log({
    level: "info",
    msg: "mirvo api listening",
    url: `http://${config.host}:${config.port}`,
    store: config.databaseUrl ? "postgres" : "memory",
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

const timers = [
  every(config.tickMs, () => system.workflow.tick()),
  every(config.tickMs, () => system.rideWorkflow.tick()),
  every(config.dispatchTickMs, () => system.dispatcher.tick()),
  every(config.surgeTickMs, () => system.recomputeSurge()),
];

function shutdown(signal: string) {
  system.log({ level: "info", msg: "shutting down", signal });
  for (const t of timers) clearInterval(t);
  void realtime.close();
  server.close(() => {
    void system.pool?.end().finally(() => process.exit(0));
    if (!system.pool) process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
