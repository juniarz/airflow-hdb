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
  await expect(page.locator('#ach-note')).toContainText('ACH is exaggerated');
});

test('unticking all 4 W-LD-S panels in checklist turns their 3D cells red and updates stats within 2 s', async ({ page }) => {
  await ready(page);
  // let the 4 s wind ramp and the flow develop (simulated seconds) so the ACH is not a start-up transient
  await expect.poll(async () => parseFloat((await page.locator('#simt').textContent()) ?? '') || 0, { timeout: 40_000 }).toBeGreaterThan(8);
  const before = await achOf(page, 'living_dining');
  const panels = ['W-LD-S-1', 'W-LD-S-2', 'W-LD-S-3', 'W-LD-S-4'];
  for (const id of panels) expect(await page.evaluate((i) => (window as any).__app.isOpeningVisualOpen(i), id)).toBe(true);
  for (const id of panels) await page.locator(`#open-${id}`).uncheck();
  for (const id of panels) {
    expect(await page.evaluate((i) => (window as any).__app.isOpeningVisualOpen(i), id)).toBe(false);
    expect(await page.evaluate((i) => (window as any).__app.getScenario().open[i], id)).toBe(false);
  }
  // the table must show a clearly different ACH (> 5 % change) within 2 s
  await expect.poll(async () => Math.abs((await achOf(page, 'living_dining')) - before) / before, { timeout: 2_000, intervals: [250] }).toBeGreaterThan(0.05);
});

test('window header tick box: indeterminate when panels are mixed, and clicking it sets every panel', async ({ page }) => {
  await ready(page);
  const header = page.locator('#open-group-W-B2-S');
  const indeterminate = () => header.evaluate((b) => (b as HTMLInputElement).indeterminate);
  const panels = ['W-B2-S-1', 'W-B2-S-2', 'W-B2-S-3'];
  const scenarioOpen = () => page.evaluate((ids) => ids.map((i) => (window as any).__app.getScenario().open[i] as boolean), panels);
  await expect(header).toBeChecked();
  expect(await indeterminate()).toBe(false);
  await page.locator('#open-W-B2-S-2').uncheck();
  await expect(header).not.toBeChecked();
  expect(await indeterminate()).toBe(true);
  expect(await scenarioOpen()).toEqual([true, false, true]);
  await header.click(); // mixed -> all open
  expect(await scenarioOpen()).toEqual([true, true, true]);
  for (const id of panels) await expect(page.locator(`#open-${id}`)).toBeChecked();
  expect(await indeterminate()).toBe(false);
  await header.click(); // all open -> all closed
  expect(await scenarioOpen()).toEqual([false, false, false]);
  for (const id of panels) {
    await expect(page.locator(`#open-${id}`)).not.toBeChecked();
    expect(await page.evaluate((i) => (window as any).__app.isOpeningVisualOpen(i), id)).toBe(false);
  }
  expect(await indeterminate()).toBe(false);
  // doors are never grouped
  await expect(page.locator('#open-group-D-B2')).toHaveCount(0);
  await expect(page.locator('#open-D-B2')).toHaveCount(1);
});

test('particles toggle on, seed from W-B2-S-2: after 5 s under SW wind, mean particle y increased (moved north)', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(e.message));
  await ready(page);
  // SW wind (default) through the 4 s ramp, so W-B2-S-2 is an inflow window
  await expect.poll(async () => parseFloat((await page.locator('#simt').textContent()) ?? '') || 0, { timeout: 40_000 }).toBeGreaterThan(5);
  await page.locator('#smoke-opening-id').selectOption('W-B2-S-2');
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

const simT = async (page: import('@playwright/test').Page) => parseFloat((await page.locator('#simt').textContent()) ?? '') || 0;
const client = (page: import('@playwright/test').Page, x: number, y: number, z = 0) =>
  page.evaluate(([a, b, c]) => (window as any).__app.planToClient(a, b, c) as { x: number; y: number }, [x, y, z]);

test('add standing fan in living room at level 3: panel lists it, speed near it rises above 1 m/s within 10 s', async ({ page }) => {
  await ready(page);
  await page.locator('#op-allClosed').click(); // still air, so any speed is the fan's
  await page.locator('#fan-kind').selectOption('standing');
  await page.locator('#fan-add').click();
  const p = await client(page, 10, 3);
  await page.mouse.click(p.x, p.y);
  await expect(page.locator('#fan-list .fan-row')).toHaveCount(1);
  await expect(page.locator('#fan-list .fan-row')).toContainText('Standing');
  await page.locator('#fan-list .fan-level').selectOption('3');
  const fans = await page.evaluate(() => (window as any).__app.getScenario().fans);
  expect(fans).toHaveLength(1);
  expect(fans[0]).toMatchObject({ id: 'f1', kind: 'standing', level: 3 });
  expect(fans[0].pos[2]).toBe(1);
  const t0 = await simT(page);
  const ahead = fans[0].pos[0] + 0.5;
  const speed = () => page.evaluate(([x, y]) => (window as any).__app.speedAt(x, y, 1.0) as Promise<number>, [ahead, fans[0].pos[1]]);
  await expect.poll(async () => (await simT(page)) - t0, { timeout: 60_000 }).toBeGreaterThan(10);
  const v = await speed();
  console.log('speed 0.5 m ahead of the fan', v);
  expect(v).toBeGreaterThan(1);
  // Delete removes it
  await page.locator('#fan-list .fan-del').click();
  await expect(page.locator('#fan-list .fan-row')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__app.getScenario().fans)).toHaveLength(0);
});

test('placing a fan outside the flat shows a toast and adds nothing; dragging the arrow tip aims the fan', async ({ page }) => {
  await ready(page);
  await page.locator('#fan-add').click();
  const out = await client(page, -1.5, -1.5);
  await page.mouse.click(out.x, out.y);
  await expect(page.locator('.toast')).toContainText('inside the flat');
  expect(await page.evaluate(() => (window as any).__app.getScenario().fans)).toHaveLength(0);
  await expect(page.locator('.toast')).toHaveCount(0, { timeout: 5_000 });
  // place for real (the mode is still on), then drag the tip from +x round to +y
  const at = await client(page, 10, 3);
  await page.mouse.click(at.x, at.y);
  await expect(page.locator('#fan-list .fan-row')).toHaveCount(1);
  const tip = await client(page, 10.7, 3, 1.0);
  const to = await client(page, 10, 5);
  await page.mouse.move(tip.x, tip.y);
  await page.mouse.down();
  await page.mouse.move((tip.x + to.x) / 2, (tip.y + to.y) / 2, { steps: 5 });
  await page.mouse.move(to.x, to.y, { steps: 5 });
  await page.mouse.up();
  const dir = await page.evaluate(() => (window as any).__app.getScenario().fans[0].dir as number[]);
  expect(dir[1]).toBeGreaterThan(0.9);
  expect(Math.abs(dir[2])).toBeLessThan(1e-6);
});

test('aircon: click the floor by a main_bed wall; row lists Low/Med/High; survives a reload through the URL', async ({ page }) => {
  await ready(page);
  await page.locator('#fan-kind').selectOption('aircon');
  await page.locator('#fan-add').click();
  await expect(page.locator('#fan-hint')).toContainText('wall');
  // far from any wall: refused
  const far = await client(page, 1.6, 2.4);
  await page.mouse.click(far.x, far.y);
  await expect(page.locator('.toast')).toContainText('wall');
  expect(await page.evaluate(() => (window as any).__app.getScenario().fans)).toHaveLength(0);
  // 0.29 m west of I-MB-B2 (x = 3.187, thickness 0.11), inside main_bed
  const at = await client(page, 2.9, 2.0);
  await page.mouse.click(at.x, at.y);
  const row = page.locator('#fan-list .fan-row');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Aircon');
  await expect(row.locator('.fan-tilt')).toHaveCount(0);
  await expect(row.locator('.fan-dir')).toHaveCount(0);
  expect(await row.locator('.fan-level option').allTextContents()).toEqual(['Off', 'Low', 'Med', 'High']);
  await row.locator('.fan-level').selectOption({ label: 'High' });
  const fans = await page.evaluate(() => (window as any).__app.getScenario().fans);
  expect(fans).toHaveLength(1);
  expect(fans[0]).toMatchObject({ kind: 'aircon', level: 3, width: 0.8, height: 0.15 });
  expect(fans[0].pos[0]).toBeCloseTo(3.187 - 0.055 - 0.15, 6);
  expect(fans[0].pos[2]).toBeCloseTo(2.2, 9);
  expect(fans[0].dir[0]).toBeCloseTo(-Math.cos(Math.PI / 6), 9);
  expect(fans[0].dir[2]).toBeCloseTo(-0.5, 9);
  await page.waitForTimeout(600); // the hash is written 300 ms after the last change
  await expect.poll(() => page.evaluate(() => location.hash), { timeout: 5_000 }).toMatch(/^#s=/);
  await page.reload();
  await expect
    .poll(async () => parseFloat((await page.locator('#mlups').textContent()) ?? '') || 0, { timeout: 20_000 })
    .toBeGreaterThan(0);
  expect(await page.evaluate(() => (window as any).__app.getScenario().fans)).toEqual(fans);
  await expect(page.locator('#fan-list .fan-row')).toContainText('Aircon');
  await expect(page.locator('#fan-list .fan-level')).toHaveValue('3');
});

test('cool air: all closed, aircon High in main_bed, Cool air on, 10 s simulated: main_bed Cool % > 5, label shows % cool', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(e.message));
  await ready(page);
  await page.locator('#op-allClosed').click(); // still air: the wind would flush main_bed through D-MB and its windows
  const coolOf = async (room: string) => parseFloat((await page.locator(`#stats tr[data-room="${room}"] td`).nth(4).textContent()) ?? '');
  /** Unrounded Cool % (the table shows whole percent). */
  const exactCool = async (room: string) => (await page.evaluate(() => (window as any).__app.cool())).rooms?.[room] ?? 0;
  await expect(page.locator('#stats thead th').nth(4)).toHaveText('Cool %');
  await expect(page.locator('#cool-air')).not.toBeChecked();
  await page.locator('#fan-kind').selectOption('aircon');
  await page.locator('#fan-add').click();
  const at = await client(page, 2.9, 2.0);
  await page.mouse.click(at.x, at.y);
  const row = page.locator('#fan-list .fan-row');
  await expect(row).toHaveCount(1);
  await row.locator('.fan-level').selectOption({ label: 'High' });
  await page.locator('#cool-air').check();
  const t0 = parseFloat((await page.locator('#simt').textContent()) ?? '0');
  await expect
    .poll(async () => parseFloat((await page.locator('#simt').textContent()) ?? '0'), { timeout: 120_000 })
    .toBeGreaterThanOrEqual(t0 + 10);
  await expect.poll(() => exactCool('main_bed'), { timeout: 5_000 }).toBeGreaterThan(5);
  await expect.poll(() => coolOf('main_bed'), { timeout: 5_000 }).toBeGreaterThanOrEqual(5);
  console.log('cool e2e', JSON.stringify(await page.evaluate(() => (window as any).__app.cool())), await page.locator('#simt').textContent());
  expect(await exactCool('bed2')).toBeLessThan(1);
  await expect(page.locator('.room-label[data-room="main_bed"]')).toContainText('% cool');
  const cool = await page.evaluate(() => (window as any).__app.cool());
  expect(cool.active).toBe(true);
  expect(cool.sources).toBeGreaterThan(0);
  // Reset clears the dye
  await page.locator('#reset').click();
  await expect.poll(async () => (await page.evaluate(() => (window as any).__app.cool())).rooms?.main_bed ?? 0, { timeout: 5_000 }).toBeLessThan(5);
  expect(errors).toEqual([]);
});

test('reloading the page restores a toggled window and wind preset', async ({ page }) => {
  await ready(page);
  await page.locator('#preset-ne').click();
  await page.evaluate(() => {
    const a = (window as any).__app;
    a.applyScenario({ ...a.getScenario(), open: { ...a.getScenario().open, 'W-MB-S-1': false } });
  });
  await expect.poll(() => page.evaluate(() => location.hash), { timeout: 5_000 }).toMatch(/^#s=/);
  await page.reload();
  await expect
    .poll(async () => parseFloat((await page.locator('#mlups').textContent()) ?? '') || 0, { timeout: 20_000 })
    .toBeGreaterThan(0);
  await expect(page.locator('#wind-deg')).toHaveText('45');
  await expect(page.locator('#wind-speed-val')).toHaveText('3.0');
  expect(await page.evaluate(() => (window as any).__app.getScenario().open['W-MB-S-1'])).toBe(false);
  expect(await page.evaluate(() => (window as any).__app.isOpeningVisualOpen('W-MB-S-1'))).toBe(false);
});

test('save A, change wind, save B, swap -> wind returns to A value', async ({ page }) => {
  await ready(page);
  await expect(page.locator('#slot-load-a')).toBeDisabled();
  await expect(page.locator('#slot-swap')).toBeDisabled();
  await page.locator('#slot-save-a').click(); // SW 225 / 2.5
  await page.locator('#preset-ne').click();
  await page.locator('#slot-save-b').click(); // NE 45 / 3
  await expect(page.locator('#slot-swap')).toBeEnabled();
  await page.locator('#slot-swap').click(); // last = B, so loads A
  await expect(page.locator('#wind-deg')).toHaveText('225');
  await expect(page.locator('#wind-speed-val')).toHaveText('2.5');
  await page.locator('#slot-swap').click(); // now loads B
  await expect(page.locator('#wind-deg')).toHaveText('45');
  await page.locator('#slot-load-a').click();
  await expect(page.locator('#wind-deg')).toHaveText('225');
  // slots survive a reload through the hash
  await expect.poll(() => page.evaluate(() => location.hash), { timeout: 5_000 }).toMatch(/&a=.+&b=/);
  await page.reload();
  await expect(page.locator('#slot-swap')).toBeEnabled();
});

test('reset re-seeds smoke and clears the averaged() history', async ({ page }) => {
  await ready(page);
  await page.locator('#smoke-opening-id').selectOption('W-B2-S-2');
  await page.locator('#smoke-opening').check();
  const stats = () => page.evaluate(() => (window as any).__debug.particleStats() as Promise<{ meanY: number; count: number }>);
  const simT = async () => parseFloat((await page.locator('#simt').textContent()) ?? '') || 0;
  await expect.poll(async () => (await stats()).count, { timeout: 5_000 }).toBeGreaterThan(1000);
  const seeded = await stats();
  await expect.poll(simT, { timeout: 60_000 }).toBeGreaterThan(10);
  const drifted = await stats();
  const avgBefore = await page.evaluate(() => (window as any).__app.averaged(1000));
  expect(avgBefore.tEnd).toBeGreaterThan(8);
  await page.locator('#reset').click();
  expect(drifted.meanY).toBeGreaterThan(seeded.meanY);
  // back near the window, not left where the old flow carried them
  await expect
    .poll(async () => Math.abs((await stats()).meanY - seeded.meanY), { timeout: 5_000 })
    .toBeLessThan(Math.abs(drifted.meanY - seeded.meanY) / 2);
  console.log('reset particleStats', seeded, drifted, await stats());
  await expect.poll(async () => page.evaluate(() => (window as any).__app.averaged(1000)?.samples ?? 0), { timeout: 10_000 }).toBeGreaterThan(0);
  const avgAfter = await page.evaluate(() => (window as any).__app.averaged(1000));
  expect(avgAfter.tEnd).toBeLessThan(5);
});
