import { expect, test } from '@playwright/test';

test('app loads: canvas present, no console errors, MLUPS readout > 0 within 10 s', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
    if (m.type() === 'error' || m.type() === 'warning') console.log(`[browser ${m.type()}] ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('http://localhost:5179/');
  await expect(page.locator('canvas#view')).toBeVisible();
  await expect
    .poll(async () => parseFloat((await page.locator('#mlups').textContent()) ?? '') || 0, { timeout: 10_000 })
    .toBeGreaterThan(0);
  await expect(page.locator('#error')).toBeHidden();
  console.log('readout', await page.locator('#mlups').textContent(), await page.locator('#rtf').textContent(), await page.locator('#dx').textContent());
  expect(errors).toEqual([]);
});

test('no WebGPU: readable full-page message instead of a blank page', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'gpu', { value: undefined }));
  await page.goto('http://localhost:5179/');
  await expect(page.locator('#error')).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('#error-msg')).toContainText('WebGPU');
});

const ready = async (page: import('@playwright/test').Page) => {
  await page.goto('http://localhost:5179/');
  await expect
    .poll(async () => parseFloat((await page.locator('#mlups').textContent()) ?? '') || 0, { timeout: 20_000 })
    .toBeGreaterThan(0);
};

const achOf = async (page: import('@playwright/test').Page, room: string) =>
  parseFloat((await page.locator(`#stats tr[data-room="${room}"] td`).nth(2).textContent()) ?? '');

test('NE preset button sets dial to 45 and speed 3', async ({ page }) => {
  await ready(page);
  await page.locator('#preset-ne').click();
  await expect(page.locator('#compass')).toHaveAttribute('data-deg', '45');
  await expect(page.locator('#wind-deg')).toHaveText('45');
  await expect(page.locator('#wind-speed')).toHaveValue('3');
  expect(await page.evaluate(() => (window as any).__app.getScenario())).toMatchObject({ windFromDeg: 45, windSpeed: 3 });
  await page.locator('#preset-calm').click();
  expect(await page.evaluate(() => (window as any).__app.getScenario())).toMatchObject({ windFromDeg: 45, windSpeed: 0.3 });
});

test('stats table has one row per room (10) with ACH numbers', async ({ page }) => {
  await ready(page);
  await expect(page.locator('#stats tr.stat-row')).toHaveCount(10);
  await expect.poll(async () => achOf(page, 'living_dining'), { timeout: 10_000 }).not.toBeNaN();
  for (const id of ['main_bed', 'bed2', 'bed3', 'corridor', 'living_dining', 'kitchen', 'yard', 'bath1', 'bath2', 'shelter']) {
    expect(await achOf(page, id)).not.toBeNaN();
  }
  await expect(page.locator('.room-label')).toHaveCount(10);
});

test('unticking W-LD-W in checklist turns its 3D cells red and updates stats within 2 s', async ({ page }) => {
  await ready(page);
  // let the 4 s wind ramp and the flow develop (simulated seconds) so the ACH is not a start-up transient
  await expect.poll(async () => parseFloat((await page.locator('#simt').textContent()) ?? '') || 0, { timeout: 40_000 }).toBeGreaterThan(8);
  const before = await achOf(page, 'living_dining');
  expect(await page.evaluate(() => (window as any).__app.isOpeningVisualOpen('W-LD-W'))).toBe(true);
  await page.locator('#open-W-LD-W').uncheck();
  expect(await page.evaluate(() => (window as any).__app.isOpeningVisualOpen('W-LD-W'))).toBe(false);
  expect(await page.evaluate(() => (window as any).__app.getScenario().open['W-LD-W'])).toBe(false);
  // the table must show a clearly different ACH (> 5 % change) within 2 s
  await expect.poll(async () => Math.abs((await achOf(page, 'living_dining')) - before) / before, { timeout: 2_000, intervals: [250] }).toBeGreaterThan(0.05);
});

test('particles toggle on, seed from W-B2-S: after 5 s under SW wind, mean particle y increased (moved north)', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(e.message));
  await ready(page);
  // SW wind (default) through the 4 s ramp, so W-B2-S is an inflow window
  await expect.poll(async () => parseFloat((await page.locator('#simt').textContent()) ?? '') || 0, { timeout: 40_000 }).toBeGreaterThan(5);
  await page.locator('#smoke-opening-id').selectOption('W-B2-S');
  await page.locator('#smoke-opening').check();
  await expect(page.locator('#smoke-note')).toHaveText('');
  const stats = () => page.evaluate(() => (window as any).__debug.particleStats() as Promise<{ meanY: number; count: number }>);
  await expect.poll(async () => (await stats()).count, { timeout: 5_000 }).toBeGreaterThan(1000);
  const before = await stats();
  const t0 = parseFloat((await page.locator('#simt').textContent()) ?? '');
  await expect.poll(async () => parseFloat((await page.locator('#simt').textContent()) ?? '') - t0, { timeout: 30_000 }).toBeGreaterThan(5);
  const after = await stats();
  console.log('particleStats', before, after);
  expect(after.count).toBeGreaterThan(1000);
  expect(after.meanY).toBeGreaterThan(before.meanY);
  expect(errors).toEqual([]);
});

test('glyph toggle shows instanced mesh with count > 0', async ({ page }) => {
  await ready(page);
  const count = () => page.evaluate(() => (window as any).__debug.glyphCount() as number);
  expect(await count()).toBe(0);
  await page.locator('#arrows').check();
  await expect.poll(count, { timeout: 10_000 }).toBeGreaterThan(0);
  await page.locator('#arrows').uncheck();
  expect(await count()).toBe(0);
});

test('smoke from a closed opening falls back to everywhere with a note; opening it reseeds from it', async ({ page }) => {
  await ready(page);
  await page.locator('#smoke-opening-id').selectOption('D-SHELTER'); // closed by default
  await page.locator('#smoke-opening').check();
  await expect(page.locator('#smoke-note')).toContainText('D-SHELTER is closed');
  await expect.poll(async () => (await page.evaluate(() => (window as any).__debug.particleStats())).count, { timeout: 5_000 }).toBeGreaterThan(1000);
  await page.locator('#open-D-SHELTER').check();
  await expect(page.locator('#smoke-note')).toHaveText('');
  await page.locator('#smoke-off').check();
  await expect(page.locator('#smoke-note')).toHaveText('');
});
