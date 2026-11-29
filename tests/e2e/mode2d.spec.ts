import { expect, test, type Page } from '@playwright/test';

// 2D mode (spec §3): the 2D/3D switch rebuilds through rebuild(), keeps the scenario and perf settings,
// and stores the mode in `p=`. Every wait polls HUD state or simulated time, never a fixed sleep.
const REBUILD_MS = 60_000;

const num = async (page: Page, id: string) => parseFloat((await page.locator(`#${id}`).textContent()) ?? '') || 0;
const app = <T>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(([f, a]) => (window as any).__app[f as string](...(a as unknown[])), [fn, args] as const) as Promise<T>;

const collectErrors = (page: Page) => {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
    if (m.type() === 'error' || m.type() === 'warning' || /^(rebuild|benchmark)/.test(m.text())) console.log(`[browser ${m.type()}] ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(e.message));
  return errors;
};

/** No rebuild running, the HUD mode line reads `mode`, and MLUPS > 0 on the new grid. */
const settled = async (page: Page, mode: string) => {
  await expect(page.locator('#mode')).toHaveText(mode, { timeout: REBUILD_MS });
  await expect.poll(() => page.evaluate(() => (window as any).__app.perf().rebuilding), { timeout: REBUILD_MS }).toBe(false);
  await expect.poll(() => num(page, 'mlups'), { timeout: REBUILD_MS }).toBeGreaterThan(0);
};

const ready = async (page: Page, url = 'http://localhost:5179/?dx=0.2') => {
  await page.goto(url);
  await expect.poll(() => num(page, 'mlups'), { timeout: REBUILD_MS }).toBeGreaterThan(0);
};

/** Waits for `s` more simulated seconds. */
const simFor = async (page: Page, s: number) => {
  const t0 = await num(page, 'simt');
  await expect.poll(async () => (await num(page, 'simt')) - t0, { timeout: 120_000 }).toBeGreaterThanOrEqual(s);
};

const to2d = async (page: Page) => {
  await page.locator('#mode-2d').click();
  await settled(page, '2D · 5 cm · z 1.1 m');
};

const clientOf = async (page: Page, x: number, y: number, z = 0) => app<{ x: number; y: number }>(page, 'planToClient', x, y, z);

test('switch to 2D: HUD shows 2D at 5 cm, MLUPS > 0, scenario kept, p= stores the mode; stats hide ACH; back to 3D restores the scene', async ({ page }) => {
  const errors = collectErrors(page);
  await ready(page);
  await expect(page.locator('#mode')).toHaveText('3D');
  await page.locator('#preset-ne').click();
  await page.locator('#open-W-LD-S-1').uncheck();
  const before = await app<any>(page, 'getScenario');
  expect(before.open['W-LD-S-1']).toBe(false);
  expect(await app(page, 'sceneInfo')).toMatchObject({ camera: 'perspective' });

  await to2d(page);
  await expect(page.locator('#dx')).toHaveText('5 cm');
  expect(await app(page, 'getScenario')).toEqual(before);
  expect(await page.locator('#open-W-LD-S-1').isChecked()).toBe(false);
  expect((await app<any>(page, 'perf')).effective).toMatchObject({ mode: '2d', dx: 0.05, z: 1.1 });
  await expect.poll(() => page.evaluate(() => location.hash), { timeout: 5_000 }).toMatch(/[#&]p=200[|]6[|]20[|]50[|]2[|]11[|]0[|]0[-]1[|][|](&|$)/);
  const info2d = await app<any>(page, 'sceneInfo');
  expect(info2d.camera).toBe('orthographic');
  expect(info2d.wallCells).toBeGreaterThan(1000);
  // W-LD-S-1 is closed in the scenario, so SOLID in the 2D grid; W-LD-S-2 is open (sill 1.0 < 1.1)
  expect(await app(page, 'openingIsSolid', 'W-LD-S-1')).toBe(true);
  expect(await app(page, 'openingIsSolid', 'W-LD-S-2')).toBe(false);
  // stats: Room, m/s, Cool % only, with the 2D note
  await expect(page.locator('#stats thead th:visible')).toHaveText(['Room', 'm/s', 'Cool %']);
  await expect(page.locator('#ach-note')).toHaveText('ACH needs 3D');
  await expect.poll(async () => (await page.locator('.room-label[data-room="living_dining"]').textContent()) ?? '', { timeout: 10_000 }).toMatch(/m\/s/);
  await expect(page.locator('.room-label[data-room="living_dining"]')).not.toContainText('ACH');
  // the perf panel's 2D resolution is live in 2D; the 3D slice-height control is hidden
  await expect(page.locator('#perf-res2d')).toBeEnabled();
  await expect(page.locator('#slice-height')).toBeHidden();
  await expect(page.locator('#z2d')).toBeVisible();

  // a reload comes back in 2D (mode from p=)
  await page.reload();
  await settled(page, '2D · 5 cm · z 1.1 m');
  expect(await app(page, 'getScenario')).toEqual(before);

  // back to 3D
  await page.locator('#mode-3d').click();
  await settled(page, '3D');
  await expect(page.locator('#dx')).toHaveText('20 cm');
  expect(await app(page, 'getScenario')).toEqual(before);
  const info3d = await app<any>(page, 'sceneInfo');
  expect(info3d.camera).toBe('perspective');
  expect(info3d.wallCells).toBeGreaterThan(0);
  expect(await app(page, 'isOpeningVisualOpen', 'W-LD-S-1')).toBe(false);
  await expect(page.locator('#stats thead th:visible')).toHaveText(['Room', 'm/s', 'ACH', 'Rating', 'Cool %']);
  await expect(page.locator('#ach-note')).toContainText('ACH is exaggerated');
  await expect(page.locator('#slice-height')).toBeVisible();
  await expect(page.locator('#perf-res2d')).toBeDisabled();
  await expect.poll(() => page.evaluate(() => location.hash), { timeout: 5_000 }).toMatch(/[#&]p=200[|]6[|]20[|]50[|]3[|]11[|]0[|]0[-]1[|][|](&|$)/);
  expect(errors).toEqual([]);
});

test('2D: clicking an opening strip toggles it and its colour; G-YARD is grey at 1.1 m with a tooltip and open at 1.6 m', async ({ page }) => {
  const errors = collectErrors(page);
  await ready(page);
  await to2d(page);
  expect(await app(page, 'openingVisual', 'W-LD-S-2')).toBe('open');
  const [x, y] = await app<[number, number]>(page, 'openingCenter', 'W-LD-S-2');
  const at = await clientOf(page, x, y);
  await page.mouse.click(at.x, at.y);
  await expect.poll(() => app(page, 'openingVisual', 'W-LD-S-2')).toBe('closed');
  expect((await app<any>(page, 'getScenario')).open['W-LD-S-2']).toBe(false);
  expect(await app(page, 'openingIsSolid', 'W-LD-S-2')).toBe(true);
  await page.mouse.click(at.x, at.y);
  await expect.poll(() => app(page, 'openingVisual', 'W-LD-S-2')).toBe('open');
  expect(await app(page, 'openingIsSolid', 'W-LD-S-2')).toBe(false);

  // G-YARD: sill 1.2 m, so solid at 1.1 m whatever its open state
  expect(await app(page, 'openingVisual', 'G-YARD-1')).toBe('solid');
  const [gx, gy] = await app<[number, number]>(page, 'openingCenter', 'G-YARD-1');
  const g = await clientOf(page, gx, gy);
  await page.mouse.move(g.x, g.y);
  await expect(page.locator('canvas#view')).toHaveAttribute('title', /closed at this height \(sill 1\.2 m\)/);
  const wasOpen = (await app<any>(page, 'getScenario')).open['G-YARD-1'];
  await page.mouse.click(g.x, g.y); // still toggles the open state, still solid in 2D
  await expect.poll(async () => (await app<any>(page, 'getScenario')).open['G-YARD-1']).toBe(!wasOpen);
  expect(await app(page, 'openingVisual', 'G-YARD-1')).toBe('solid');
  if (wasOpen) await page.mouse.click(g.x, g.y);
  await expect.poll(async () => (await app<any>(page, 'getScenario')).open['G-YARD-1']).toBe(true);

  // height 1.6 m: rebuilds the 2D grid; G-YARD is inside its band (1.2-2.1) and open
  await page.locator('#z2d').selectOption('1.6');
  await settled(page, '2D · 5 cm · z 1.6 m');
  expect(await app(page, 'openingVisual', 'G-YARD-1')).toBe('open');
  expect(await app(page, 'openingIsSolid', 'G-YARD-1')).toBe(false);
  await expect.poll(() => page.evaluate(() => location.hash), { timeout: 5_000 }).toMatch(/[#&]p=[^&]*[|]2[|]16/);
  expect(errors).toEqual([]);
});

test('2D: smoke from W-B2-S-2 moves north (plan +y) under SW wind; arrows draw', async ({ page }) => {
  const errors = collectErrors(page);
  await ready(page);
  await to2d(page);
  await simFor(page, 5); // through the 4 s wind ramp
  await page.locator('#smoke-opening-id').selectOption('W-B2-S-2');
  await page.locator('#smoke-opening').check();
  await expect(page.locator('#smoke-note')).toHaveText('');
  const stats = () => page.evaluate(() => (window as any).__debug.particleStats() as Promise<{ meanY: number; count: number }>);
  await expect.poll(async () => (await stats()).count, { timeout: 10_000 }).toBeGreaterThan(1000);
  const before = await stats();
  await simFor(page, 4);
  const after = await stats();
  console.log('2D particleStats', before, after);
  expect(after.count).toBeGreaterThan(1000);
  expect(after.meanY).toBeGreaterThan(before.meanY);
  await page.locator('#arrows').check();
  await expect.poll(() => page.evaluate(() => (window as any).__debug.glyphCount() as number), { timeout: 10_000 }).toBeGreaterThan(0);
  expect(errors).toEqual([]);
});

test('2D: aircon High in main_bed, all closed: Cool % > 5 after 10 s; ceiling fans are greyed', async ({ page }) => {
  const errors = collectErrors(page);
  await ready(page);
  await to2d(page);
  await page.locator('#op-allClosed').click();
  await page.locator('#fan-kind').selectOption('aircon');
  await page.locator('#fan-add').click();
  const at = await clientOf(page, 2.9, 2.0);
  await page.mouse.click(at.x, at.y);
  const row = page.locator('#fan-list .fan-row');
  await expect(row).toHaveCount(1);
  await row.locator('.fan-level').selectOption({ label: 'High' });
  await page.locator('#cool-air').check();
  await simFor(page, 10);
  const exactCool = async (room: string) => (await app<any>(page, 'cool')).rooms?.[room] ?? 0;
  await expect.poll(() => exactCool('main_bed'), { timeout: 5_000 }).toBeGreaterThan(5);
  console.log('2D cool', JSON.stringify(await app(page, 'cool')));
  const cool = await app<any>(page, 'cool');
  expect(cool.active).toBe(true);
  expect(cool.sources).toBeGreaterThan(0);
  expect(await exactCool('bed2')).toBeLessThan(1);
  await expect(page.locator('.room-label[data-room="main_bed"]')).toContainText('% cool');

  // a ceiling fan: listed greyed with the 2D note
  await page.locator('#fan-kind').selectOption('ceiling');
  await page.locator('#fan-add').click();
  const c = await clientOf(page, 10.6, 4.5);
  await page.mouse.click(c.x, c.y);
  const ceil = page.locator('#fan-list .fan-row.not-2d');
  await expect(ceil).toHaveCount(1);
  await expect(ceil).toContainText('not simulated in 2D');
  expect(errors).toEqual([]);
});
