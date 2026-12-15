// Mirvo Ops end to end on the built console, against an api with OPS_TOKEN set and the simulator running inside it:
// sign-in, the live overview, activity, queues, a manual chaos change, a real drill that kills the worker role and
// recovers, and health -- with axe (WCAG 2.1 A + AA) on every screen, at 390 and 1280 px.
import { expect, test, type Page } from "@playwright/test";
import { E2E_OPS_TOKEN } from "./ops-token";
import { expectAccessible } from "./support";

async function signIn(page: Page) {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1, name: "Mirvo Ops" })).toBeVisible();
  await page.getByLabel("Ops token").fill(E2E_OPS_TOKEN);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { level: 2, name: "Harbourline" })).toBeVisible();
}

/** The section links: side nav on desktop, bottom nav on phones (only one of the two is visible). */
const nav = (page: Page, name: string) => page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: new RegExp(`^${name}`) }).locator("visible=true");

test("sign-in refuses a wrong token and is accessible", async ({ page }) => {
  await page.goto("/");
  await expectAccessible(page, "ops sign-in");
  await page.getByLabel("Ops token").fill("wrong-token-wrong-token-wrong");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("That token was not accepted.")).toBeVisible();
  await expectAccessible(page, "ops sign-in with an error");
});

test("overview, activity, queues and health show the simulated city live", async ({ page }) => {
  await signIn(page);
  const map = page.getByRole("region", { name: "Live map of Harbourline" });
  await expect(map).toBeVisible();
  // the simulator brings drivers and couriers online within a few seconds
  await expect(page.getByText(/[1-9]\d* drivers online/)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("heading", { name: "Last 15 minutes" })).toBeVisible();
  await expectAccessible(page, "ops overview");
  await page.getByRole("button", { name: "Kestrel Valley" }).click();
  await expect(page.getByRole("region", { name: "Live map of Kestrel Valley" })).toBeVisible();

  await nav(page, "Activity").click();
  await expect(page.getByRole("heading", { level: 2, name: "Activity" })).toBeVisible();
  await expect(page.getByRole("table", { name: "Orders" }).or(page.getByRole("heading", { name: "Nothing here yet" }))).toBeVisible({ timeout: 20_000 });
  await expectAccessible(page, "ops activity (orders)");
  await page.getByRole("tab", { name: "Trips" }).click();
  await expect(page.getByRole("table", { name: "Trips" }).or(page.getByRole("heading", { name: "Nothing here yet" }))).toBeVisible({ timeout: 20_000 });
  await expectAccessible(page, "ops activity (trips)");
  await page.getByRole("tab", { name: "Alerts" }).click();
  await expect(page.getByRole("switch", { name: "Show resolved alerts" })).toBeVisible();
  await expectAccessible(page, "ops activity (alerts)");

  await nav(page, "Queues").click();
  await expect(page.getByRole("table", { name: "Sagas" }).or(page.getByRole("heading", { name: "No sagas" }))).toBeVisible({ timeout: 20_000 });
  await expectAccessible(page, "ops queues (sagas)");
  await page.getByRole("tab", { name: "Dead letters" }).click();
  await expect(page.getByRole("heading", { name: "The dead-letter queue is empty" }).or(page.getByRole("table", { name: "Dead letters" }))).toBeVisible();
  await expectAccessible(page, "ops queues (dlq)");
  await page.getByRole("tab", { name: "Streams and outbox" }).click();
  await expect(page.getByRole("table", { name: "Consumer groups" })).toBeVisible();
  await expectAccessible(page, "ops queues (streams)");

  await nav(page, "Health").click();
  await expect(page.getByRole("table", { name: "Processes" })).toBeVisible();
  await expect(page.getByRole("region", { name: "SLO: Availability" })).toBeVisible();
  await expectAccessible(page, "ops health");
});

test("a manual chaos fault applies and reverts; the worker-kill drill recovers by itself", async ({ page }) => {
  await signIn(page);
  await nav(page, "Drills").click();
  const chaos = page.getByRole("region", { name: "Payment provider chaos" });
  await expect(chaos.getByText("Normal", { exact: true })).toBeVisible();
  await expectAccessible(page, "ops drills");
  await chaos.getByLabel("Added latency (ms)").fill("300");
  await chaos.getByLabel("Revert after (s)").fill("30");
  await chaos.getByRole("button", { name: "Apply fault" }).click();
  await expect(chaos.getByText("Fault active")).toBeVisible();
  await expect(chaos.getByRole("timer", { name: /Chaos reverts in \d+ seconds/ })).toBeVisible();
  await chaos.getByRole("button", { name: "Back to normal" }).click();
  await expect(chaos.getByText("Normal", { exact: true })).toBeVisible();

  const sim = page.getByRole("region", { name: "Traffic simulator" });
  await expect(sim.getByText("Running", { exact: true })).toBeVisible({ timeout: 20_000 });

  // a drill from the other viewport's run may still be finishing: wait until none is running
  const run = page.getByRole("button", { name: "Run drill: Kill the worker" });
  await expect(run).toBeEnabled({ timeout: 60_000 });
  await run.click();
  const card = page.getByRole("region", { name: "Running drill: Kill the worker" });
  await expect(card).toBeVisible();
  await expect(card.getByRole("list", { name: "Drill timeline" })).toContainText("worker");
  await expectAccessible(page, "ops drill running");
  await expect(card).toBeHidden({ timeout: 60_000 });
  const history = page.getByRole("list", { name: "Drill history" });
  await expect(history.getByRole("listitem").first()).toContainText("Kill the worker");
  await expect(history.getByRole("listitem").first()).toContainText("Recovered");
});
