// npm run hash-password -- reads a password from stdin (one line) and prints the OWNER_PASSWORD_HASH value.
// From stdin, not an argument, so the password does not land in shell history or the process list:
//   npm run hash-password                     (type it, press Enter; it is echoed, so mind who is watching)
//   printf '%s' "$PW" | npm run -s hash-password    (-s: only the hash on stdout)
// Put the output in .env as OWNER_PASSWORD_HASH=... (colon-separated, so nothing in it is expanded by a shell or by
// docker compose).
import { createInterface } from "node:readline";
import { hashPassword } from "./auth.js";
import { MIN_PASSWORD_LENGTH } from "./config.js";

if (process.stdin.isTTY) process.stderr.write("Password: ");
const rl = createInterface({ input: process.stdin });
const line = await new Promise<string>((resolve) => {
  let got = false;
  rl.once("line", (l) => {
    got = true;
    resolve(l);
  });
  rl.once("close", () => {
    if (!got) resolve("");
  });
});
rl.close();
const password = line.replace(/\r$/, "");
if (password.length < MIN_PASSWORD_LENGTH) {
  console.error(`password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  process.exit(1);
}
console.log(await hashPassword(password));
