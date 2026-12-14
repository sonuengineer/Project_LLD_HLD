// Local development: builds the server once, then runs the API (in-memory adapters unless DATABASE_URL is set) on
// 127.0.0.1:4290 and the Vite dev servers for Mirvo Food on http://127.0.0.1:5290 and Mirvo Ride on
// http://127.0.0.1:5291 (both proxy /api, WebSocket included, to the API).
// Ctrl+C stops both. Server changes need a restart; the web app hot-reloads.
import { spawn, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bin = (pkg, file) => join(root, "node_modules", pkg, file);

console.log("building the server...");
const build = spawnSync(process.execPath, [bin("typescript", "bin/tsc"), "-b", "server/tsconfig.build.json"], { cwd: root, stdio: "inherit" });
if (build.status !== 0) process.exit(build.status ?? 1);

const children = [
  spawn(process.execPath, ["server/dist/main-api.js"], { cwd: root, stdio: "inherit", env: { ...process.env, PORT: process.env.PORT ?? "4290" } }),
  spawn(process.execPath, [bin("vite", "bin/vite.js"), "--host", "127.0.0.1", "--port", "5290", "--strictPort"], {
    cwd: join(root, "apps", "food-web"),
    stdio: "inherit",
  }),
  spawn(process.execPath, [bin("vite", "bin/vite.js"), "--host", "127.0.0.1", "--port", "5291", "--strictPort"], {
    cwd: join(root, "apps", "ride-web"),
    stdio: "inherit",
  }),
];
console.log("\nMirvo Food: http://127.0.0.1:5290  (kitchen: /kitchen/start, courier: /courier/start)");
console.log("Mirvo Ride: http://127.0.0.1:5291  (driver: /drive/start)\n");

let stopping = false;
const stop = (code = 0) => {
  if (stopping) return;
  stopping = true;
  for (const c of children) c.kill();
  process.exitCode = code;
};
for (const c of children) c.on("exit", (code) => stop(code ?? 0));
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
