// Live: Mirvo Ops signs in with the server's OPS_TOKEN, shows the cities moving, and runs the worker-kill drill: the
// worker container exits, Docker restarts it, the console records the recovery. Skipped without MIRVO_LIVE_OPS_TOKEN.
import { expect, test, type Page } from "@playwright/test";
import { shot } from "./shots";

const TOKEN = process.env.MIRVO_LIVE_OPS_TOKEN ?? "";
const nav = (page: Page, name: string) => page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: new RegExp(`^${name}`) }).locator("visible=true");

test("the operator sees both cities live and a worker-kill drill recovers", async ({ page }) => {
  test.skip(TOKEN.length === 0, "set MIRVO_LIVE_OPS_TOKEN");
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1, name: "Mirvo Ops" })).toBeVisible();
  await page.getByLabel("Ops token").fill(TOKEN);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { level: 2, name: "Harbourline" })).toBeVisible();
  await shot(page, "ops-overview");

  await nav(page, "Drills").click();
  await expect(page.getByRole("region", { name: "Traffic simulator" }).getByText("Running", { exact: true })).toBeVisible({ timeout: 30_000 });
  const run = page.getByRole("button", { name: "Run drill: Kill the worker" });
  // drills have a global cooldown: wait for it rather than fail if someone ran one a few minutes ago
  await expect(run).toBeEnabled({ timeout: 300_000 });
  await run.click();
  const card = page.getByRole("region", { name: "Running drill: Kill the worker" });
  await expect(card).toBeVisible();
  await shot(page, "ops-drill-running");
  await expect(card).toBeHidden({ timeout: 120_000 });
  const latest = page.getByRole("list", { name: "Drill history" }).getByRole("listitem").first();
  await expect(latest).toContainText("Kill the worker");
  await expect(latest).toContainText("Recovered");
  await shot(page, "ops-drill-recovered");
});
