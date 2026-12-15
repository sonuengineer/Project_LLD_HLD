// The simulator process (stage 4) for the split deployment: synthetic riders, eaters, drivers, couriers and kitchens
// driving the api at SIM_API_URL through its public HTTP + WebSocket API, steered by the ops console through Redis
// (knobs, status, drill commands). Memory mode runs the same Simulator inside main-api (SIMULATOR=1) instead.
import { RedisSimControl } from "./simulator/control.js";
import { Simulator } from "./simulator/simulator.js";
import { simEnv } from "./config.js";
import { jsonLogger } from "./platform/errors.js";
import { RedisProcessRegistry, startHeartbeat } from "./platform/metrics.js";
import { createRedis, redisReady } from "./platform/redis.js";

const log = jsonLogger;
const apiUrl = process.env.SIM_API_URL ?? "http://127.0.0.1:4290";
const redisUrl = process.env.REDIS_URL;
if (!redisUrl) {
  log({ level: "error", msg: "main-simulator needs REDIS_URL (memory mode: SIMULATOR=1 on main-api instead)" });
  process.exit(2);
}
const env = simEnv(process.env);
const redis = createRedis(redisUrl, log, "mirvo-simulator");
await redisReady(redis);
const control = new RedisSimControl(redis, { paused: env.paused, rate: env.rate });
const beat = startHeartbeat(new RedisProcessRegistry(redis), "simulator");
const sim = new Simulator({
  apiUrl,
  control,
  log,
  config: { seed: env.seed, driversPerCity: env.driversPerCity, couriersPerCity: env.couriersPerCity, kitchensPerCity: env.kitchensPerCity },
});
await sim.start();
log({ level: "info", msg: "mirvo simulator running", apiUrl, rate: env.rate, paused: env.paused });

function shutdown(signal: string) {
  log({ level: "info", msg: "simulator shutting down", signal });
  beat.stop();
  void sim
    .stop()
    .then(() => redis.disconnect())
    .finally(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
