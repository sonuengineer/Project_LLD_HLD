/**
 * Stage 3: `npm start` -- reads the config, starts the app, and shuts down cleanly on Ctrl+C.
 *
 *   node dist/main.js [--config path/to/sinkhole.json]     (default: config/sinkhole.json)
 *
 * Exit codes: 0 after a clean shutdown, 1 when it could not start (the reason is printed, nothing was left
 * listening), 2 when shutdown itself failed (e.g. stats could not be saved).
 */
import { SinkholeApp } from "./app.js";
import { loadConfig } from "./config.js";

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const configPath = argValue("--config") ?? "config/sinkhole.json";
  let app: SinkholeApp;
  try {
    const config = loadConfig(configPath);
    app = new SinkholeApp({ config, log: (m) => console.log(`[${new Date().toISOString()}] ${m}`) });
    const { dns, admin } = await app.start();
    console.log(`DNS sinkhole running. Config: ${configPath}`);
    for (const d of dns) console.log(`  DNS      udp ${d.host.includes(":") ? `[${d.host}]` : d.host}:${d.port}`);
    console.log(`  admin    http://127.0.0.1:${admin.port}/`);
    console.log(`  data     ${config.dataDir}`);
    console.log(`  blocking ${app.proxy?.blockList.size ?? 0} domains from local/saved lists; downloading URL lists in the background`);
    console.log("Press Ctrl+C to stop. While stopped, a PC pointed at this server has NO DNS -- see README.");
  } catch (e) {
    console.error(`could not start: ${(e as Error).message}`);
    process.exitCode = 1;
    return;
  }

  let stopping = false;
  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    console.log(`\n${signal}: stopping -- closing sockets and saving stats...`);
    const force = setTimeout(() => {
      console.error("shutdown took longer than 5 s, exiting anyway");
      process.exit(2);
    }, 5000);
    force.unref();
    app.stop().then(
      () => {
        console.log("stopped cleanly.");
        process.exit(0);
      },
      (e: Error) => {
        console.error(`shutdown error: ${e.message}`);
        process.exit(2);
      },
    );
  };
  for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK"] as const) process.on(sig, () => shutdown(sig));
}

void main();
