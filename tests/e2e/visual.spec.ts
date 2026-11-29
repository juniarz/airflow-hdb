import { expect, test, type Page } from '@playwright/test';

// Needs the dev server (hooks on window.__app exist only in dev). Waits on simulated time, not wall time.
const SIM_SECONDS = 20;
const WINDOW_S = 2;

const simTime = async (page: Page) => parseFloat((await page.locator('#simt').textContent()) ?? '') || 0;

async function run(page: Page, preset: 'sw' | 'ne') {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto('http://localhost:5179/');
  await expect
    .poll(async () => parseFloat((await page.locator('#mlups').textContent()) ?? '') || 0, { timeout: 30_000 })
    .toBeGreaterThan(0);
  await page.locator(`#preset-${preset}`).click();
  const t0 = await simTime(page);
  await expect.poll(() => simTime(page), { timeout: 240_000, intervals: [1000] }).toBeGreaterThanOrEqual(t0 + SIM_SECONDS);
  await page.locator('.slice-btn', { hasText: /^1\.1$/ }).click();
  await page.evaluate(() => (window as any).__app.setView('top'));
  // let the slice texture and the stats window catch up (another 2 simulated s)
  const t1 = await simTime(page);
  await expect.poll(() => simTime(page), { timeout: 60_000, intervals: [500] }).toBeGreaterThanOrEqual(t1 + WINDOW_S);
  await page.screenshot({ path: `test-results/visual-${preset}.png` });
  const avg = await page.evaluate((w) => (window as any).__app.averaged(w), WINDOW_S);
  const info = {
    preset,
    dx: await page.locator('#dx').textContent(),
    mlups: await page.locator('#mlups').textContent(),
    rtf: await page.locator('#rtf').textContent(),
    ...avg,
  };
  console.log(JSON.stringify(info));
  return avg as { flows: Record<string, number> };
}

// Flows are m3/s, positive = into the flat (exterior openings: rooms[1] is 'outside', so stats' + is outward).
test('SW monsoon: W-B2-S and W-LD-W blow in, D-MAIN or G-YARD blow out', async ({ page }) => {
  const { flows } = await run(page, 'sw');
  expect(flows['W-B2-S']).toBeGreaterThan(0);
  expect(flows['W-LD-W']).toBeGreaterThan(0);
  expect(Math.min(flows['D-MAIN'], flows['G-YARD'])).toBeLessThan(0);
});

test('NE monsoon: D-MAIN or G-YARD blow in', async ({ page }) => {
  const { flows } = await run(page, 'ne');
  expect(Math.max(flows['D-MAIN'], flows['G-YARD'])).toBeGreaterThan(0);
});
