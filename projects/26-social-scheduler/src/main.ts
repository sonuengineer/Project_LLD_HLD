// npm start -- the day-to-day app: load + validate the config, open the data file, start ticking, serve the page
// on http://127.0.0.1:<port>. Ctrl+C stops it gracefully (see SchedulerService.stop for what happens to a send
// that is in flight at that moment).
//
//   node dist/main.js [--config path\to\config.json]     default: config.local.json next to package.json
import { fileURLToPath } from "node:url";
import { buildProviders, loadConfig } from "./config.js";
import { ConfigError, StoreError } from "./errors.js";
import { createAppServer } from "./server.js";
import { SchedulerService } from "./service.js";

function configPathFromArgs(argv: readonly string[]): string {
  const i = argv.indexOf("--config");
  if (i >= 0) {
    const value = argv[i + 1];
    if (!value) throw new ConfigError("CONFIG_MISSING", "--config needs a path after it");
    return value;
  }
  return fileURLToPath(new URL("../config.local.json", import.meta.url));
}

function stamp(): string {
  return new Date().toISOString();
}

function log(line: string): void {
  console.log(`${stamp()} ${line}`);
}

async function main(): Promise<void> {
  const configPath = configPathFromArgs(process.argv.slice(2));
  const config = loadConfig(configPath);
  const providers = buildProviders(config, { log });
  const { service, recovered, fresh } = await SchedulerService.open({
    dataFile: config.dataFile,
    providers,
    tickIntervalMs: config.tickIntervalMs,
    maxAttempts: config.maxAttempts,
    initialBackoffMs: config.initialBackoffMs,
    maxBackoffMs: config.maxBackoffMs,
    log,
  });
  const posts = service.scheduler.list();
  log(`config: ${configPath}`);
  log(`data file: ${config.dataFile} (${fresh ? "new, starting empty" : `loaded ${posts.length} post(s)`})`);
  for (const r of recovered) {
    log(`RECOVERED post ${r.postId} channel ${r.channel}: ${r.reason === "INTERRUPTED" ? "was mid-send when the app stopped -> dead_letter (check the platform, then Retry on the page if it is missing)" : "channel is no longer in the config -> dead_letter"}`);
  }
  const channels = Object.entries(config.channels).map(([name, c]) => ({ name, type: c.type }));
  log(`channels: ${channels.map((c) => `${c.name} (${c.type})`).join(", ")}`);

  const server = createAppServer(service, channels);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, "127.0.0.1", () => resolve());
  });
  service.start();
  log(`open http://127.0.0.1:${config.port}  (Ctrl+C to stop; ticking every ${config.tickIntervalMs} ms)`);

  let stopping = false;
  const shutdown = (signal: string): void => {
    if (stopping) {
      log(`${signal} again: exiting now. Anything still in flight will show as interrupted on the next start.`);
      process.exit(130);
    }
    stopping = true;
    log(`${signal}: stopping -- no new sends; waiting for an in-flight send to finish (Ctrl+C again to force)`);
    server.close();
    server.closeAllConnections();
    // Bluesky's worst case is 5 sequential requests (session, record, refresh, session, record), each capped.
    service.stop(config.requestTimeoutMs * 5 + 5_000).then(
      (result) => {
        log(`stopped (in-flight: ${result.inFlight}); data saved to ${config.dataFile}`);
        process.exit(0);
      },
      (err: unknown) => {
        log(`stopped, but the final save FAILED: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      },
    );
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGBREAK", () => shutdown("SIGBREAK")); // Windows: Ctrl+Break, and what some Windows tools send
}

main().catch((err: unknown) => {
  if (err instanceof ConfigError || err instanceof StoreError) {
    console.error(`\nCannot start: [${err.code}] ${err.message}\n`);
  } else if (typeof err === "object" && err !== null && (err as { code?: unknown }).code === "EADDRINUSE") {
    console.error(`\nCannot start: the port is already in use. Is another copy running? Or change "port" in the config.\n`);
  } else {
    console.error(err);
  }
  process.exit(1);
});
