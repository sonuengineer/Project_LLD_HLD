// The worker process (stage 3): outbox relay, stream consumers (payment sagas, notifications, menu cache, search)
// and the sweeps, against Postgres + Redis. Several can run: the relay uses SKIP LOCKED, consumers share their
// groups, every saga write is conditional. No HTTP besides a tiny health endpoint for the container check.
import http from "node:http";
import { boot } from "./boot.js";
import { WorkerRole } from "./worker.js";

const { config, system, s3, close } = await boot("mirvo-worker");
if (!config.databaseUrl || !config.redisUrl) {
  system.log({ level: "error", msg: "the worker process needs DATABASE_URL and REDIS_URL (memory mode runs the worker inside main-api)" });
  process.exit(2);
}
const worker = new WorkerRole(system, s3.consumers, { consumerName: `worker-${process.pid}`, pollMs: config.pollMs, sweepMs: config.tickMs });
await worker.start();
system.log({ level: "info", msg: "mirvo worker running", consumers: s3.consumers.map((c) => c.group) });

const health = http.createServer((req, res) => {
  res.writeHead(req.url === "/health" ? 200 : 404, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: req.url === "/health", published: system.relay.published }));
});
health.listen(Number(process.env.WORKER_HEALTH_PORT ?? 4298), "127.0.0.1");

function shutdown(signal: string) {
  system.log({ level: "info", msg: "worker shutting down", signal });
  health.close();
  void worker
    .stop()
    .then(() => close())
    .finally(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
