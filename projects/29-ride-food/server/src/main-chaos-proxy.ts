// The chaos-proxy process: CHAOS_TARGET (09-payments' URL), CHAOS_PORT, CHAOS_TOKEN (enables /__chaos).
import { ChaosProxy } from "./chaos/proxy.js";

const target = process.env.CHAOS_TARGET ?? "http://127.0.0.1:8009";
const port = Number(process.env.CHAOS_PORT ?? 4299);
const token = process.env.CHAOS_TOKEN && process.env.CHAOS_TOKEN.length >= 16 ? process.env.CHAOS_TOKEN : null;
const proxy = new ChaosProxy({ target, token });
const bound = await proxy.listen(port, process.env.CHAOS_HOST ?? "127.0.0.1");
console.log(JSON.stringify({ level: "info", msg: "chaos-proxy listening", port: bound, target, control: token !== null }));
const stop = () => void proxy.close().finally(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
