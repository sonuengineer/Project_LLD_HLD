/**
 * Stage 3: `npm run ask -- <name> [port] [host]` -- send ONE real UDP DNS query (type A) and print the answer.
 * For checking the sinkhole on a high port, where Windows' own tools do not help: Resolve-DnsName only talks to
 * port 53, and nslookup's -port option did not get a reply from a high port on the PC this was built on.
 * Exit code 0 = got a reply (whatever its rcode), 1 = no reply within 3 s.
 */
import dgram from "node:dgram";
import { RCODE, TYPE, buildQuery, decodeResponse } from "./wire.js";

const [name, portArg = "53", host = "127.0.0.1"] = process.argv.slice(2);
if (!name) {
  console.error("usage: npm run ask -- <name> [port=53] [host=127.0.0.1]");
  process.exit(2);
}
const rcodeName = (n: number): string => Object.entries(RCODE).find(([, v]) => v === n)?.[0] ?? String(n);
const sock = dgram.createSocket(host.includes(":") ? "udp6" : "udp4");
const timer = setTimeout(() => {
  console.log(`${name}: no reply from ${host}:${portArg} within 3 s (is the sinkhole running?)`);
  sock.close();
  process.exitCode = 1;
}, 3000);
sock.on("message", (buf) => {
  clearTimeout(timer);
  sock.close();
  const r = decodeResponse(buf);
  console.log(`${name} via ${host}:${portArg}: ${rcodeName(r.header.rcode)}, ${r.answers.length} answer(s)`);
});
sock.send(buildQuery(Math.floor(Math.random() * 0x10000), name, TYPE.A), Number(portArg), host);
