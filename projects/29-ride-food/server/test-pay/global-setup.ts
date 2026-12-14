// Starts 09-payments (deploy/payments-test.compose.yml, project p29-pay-test) and removes it with its volumes after
// the run. PAY_TEST_KEEP=1 leaves it running between runs; PAY_TEST_URL points at an already running 09 instead.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const COMPOSE = fileURLToPath(new URL("../../deploy/payments-test.compose.yml", import.meta.url));
const compose = (...args: string[]) => execFileSync("docker", ["compose", "-f", COMPOSE, ...args], { stdio: "inherit" });

export default async function setup(): Promise<() => Promise<void>> {
  if (process.env.PAY_TEST_URL) return async () => undefined;
  compose("up", "-d", "--wait");
  return async () => {
    if (process.env.PAY_TEST_KEEP !== "1") compose("down", "-v");
  };
}
