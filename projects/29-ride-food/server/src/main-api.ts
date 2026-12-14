// The api process. Stage 1 also runs the order workflow on a timer in this process (it moves to the worker in
// stage 3). DATABASE_URL set -> Postgres; unset -> in-memory adapters (handy for a quick local look).
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { memorySystem, postgresSystem } from "./compose.js";

const config = loadConfig();
const system = config.databaseUrl
  ? await postgresSystem(config.databaseUrl, { timings: config.timings })
  : memorySystem({ timings: config.timings });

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

const timer = setInterval(() => {
  void system.workflow.tick();
}, config.tickMs);

function shutdown(signal: string) {
  system.log({ level: "info", msg: "shutting down", signal });
  clearInterval(timer);
  server.close(() => {
    void system.pool?.end().finally(() => process.exit(0));
    if (!system.pool) process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
