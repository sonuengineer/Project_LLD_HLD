// The worker process (stage 3): outbox relay, stream consumers (payment sagas, notifications, menu cache, search)
// and the sweeps, against Postgres + Redis. Several can run: the relay uses SKIP LOCKED, consumers share their
// groups, every saga write is conditional. No HTTP besides a tiny health endpoint for the container check.
// Stage 4: a heartbeat for the ops health page; on each beat it checks the worker-kill drill flag and exits hard
// (code 1, no drain -- a crash) when the flag is newer than its own start, so its supervisor restarts it.
import http from "node:http";
import { KILL_WORKER_KEY, boot } from "./boot.js";
import { startHeartbeat } from "./platform/metrics.js";
import { WorkerRole } from "./worker.js";

const { config, system, s3, redis, close } = await boot("mirvo-worker");
if (!config.databaseUrl || !config.redisUrl) {
  system.log({ level: "error", msg: "the worker process needs DATABASE_URL and REDIS_URL (memory mode runs the worker inside main-api)" });
  process.exit(2);
}
const worker = new WorkerRole(system, s3.consumers, { consumerName: `worker-${process.pid}`, pollMs: config.pollMs, sweepMs: config.tickMs, notifications: s3.inboxStore });
await worker.start();
system.log({ level: "info", msg: "mirvo worker running", consumers: s3.consumers.map((c) => c.group) });

const beat = startHeartbeat(s3.processes, "worker", 2000, async () => {
  const flag = await redis!.get(`mirvo:${KILL_WORKER_KEY}`);
  if (flag && Number(flag) > beat.startedAt) {
    system.log({ level: "warn", msg: "drill: worker-kill flag seen, exiting without a drain" });
    process.exit(1);
  }
});

const health = http.createServer((req, res) => {
  res.writeHead(req.url === "/health" ? 200 : 404, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: req.url === "/health", published: system.relay.published }));
});
health.listen(Number(process.env.WORKER_HEALTH_PORT ?? 4298), "127.0.0.1");

function shutdown(signal: string) {
  system.log({ level: "info", msg: "worker shutting down", signal });
  health.close();
  beat.stop();
  void worker
    .stop()
    .then(() => close())
    .finally(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
