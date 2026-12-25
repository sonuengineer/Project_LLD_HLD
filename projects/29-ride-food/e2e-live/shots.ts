// Screenshots for the README and portfolio, only when MIRVO_LIVE_SHOTS is set (a folder, e.g. docs/screenshots).
import type { Page } from "@playwright/test";

export async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.MIRVO_LIVE_SHOTS;
  if (!dir) return;
  await page.waitForTimeout(800); // let the map tiles and photos settle
  await page.screenshot({ path: `${dir}/${name}.png` });
}
