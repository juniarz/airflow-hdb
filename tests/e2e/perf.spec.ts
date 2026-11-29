import { expect, test, type Page } from '@playwright/test';

// Rebuilds at 10 cm take a few seconds, so every wait here polls HUD state with a generous timeout.
const REBUILD_MS = 60_000;

const num = async (page: Page, id: string) => parseFloat((await page.locator(`#${id}`).textContent()) ?? '') || 0;

const collectErrors = (page: Page) => {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
    if (m.type() === 'error' || m.type() === 'warning' || /^(rebuild|benchmark)/.test(m.text())) console.log(`[browser ${m.type()}] ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(e.message));
  return errors;
};

/** Waits until no rebuild is running, the HUD shows `dx`, and MLUPS > 0 on the new grid. */
const settled = async (page: Page, dx: string) => {
  await expect(page.locator('#dx')).toHaveText(dx, { timeout: REBUILD_MS });
  await expect.poll(() => page.evaluate(() => (window as any).__app.perf().rebuilding), { timeout: REBUILD_MS }).toBe(false);
  await expect.poll(() => num(page, 'mlups'), { timeout: REBUILD_MS }).toBeGreaterThan(0);
};

const ready = async (page: Page, url = 'http://localhost:5179/') => {
  await page.goto(url);
  await expect.poll(() => num(page, 'mlups'), { timeout: REBUILD_MS }).toBeGreaterThan(0);
};

const logReadout = async (page: Page, label: string) => {
  // let a few 1 s MLUPS windows pass on the new grid (simulated time, not a sleep)
  const t0 = await num(page, 'simt');
  await expect.poll(async () => (await num(page, 'simt')) - t0, { timeout: REBUILD_MS }).toBeGreaterThan(3);
  console.log(`perf ${label}: MLUPS ${await num(page, 'mlups')}, real time ${await num(page, 'rtf')}, dx ${await page.locator('#dx').textContent()}`,
    JSON.stringify(await page.evaluate(() => (window as any).__app.perf())));
};

test('Low rebuilds at 20 cm and keeps the scenario; High goes back to 10 cm', async ({ page }) => {
  const errors = collectErrors(page);
  await ready(page, 'http://localhost:5179/?dx=0.125');
  await page.locator('#open-W-LD-S-1').uncheck();
  expect(await page.evaluate(() => (window as any).__app.isOpeningVisualOpen('W-LD-S-1'))).toBe(false);

  await page.locator('#perf-low').click();
  await settled(page, '20 cm');
  await expect(page.locator('#margin')).toHaveText('3 m');
  await expect(page.locator('#nparticles')).toHaveText('5000');
  await expect(page.locator('#perf-preset')).toHaveText('Low');
  await expect(page.locator('#perf-low')).toHaveClass(/\bon\b/);
  // the closed window is still closed: scenario, checkbox, 3D colour and solver cells
  expect(await page.evaluate(() => (window as any).__app.getScenario().open['W-LD-S-1'])).toBe(false);
  await expect(page.locator('#open-W-LD-S-1')).not.toBeChecked();
  expect(await page.evaluate(() => (window as any).__app.isOpeningVisualOpen('W-LD-S-1'))).toBe(false);
  expect(await page.evaluate(() => (window as any).__app.openingIsSolid('W-LD-S-1'))).toBe(true);
  expect(await page.evaluate(() => (window as any).__app.openingIsSolid('W-LD-S-2'))).toBe(false);
  await logReadout(page, 'low');

  // the URL hash carries p=, and a reload restores it
  await expect.poll(() => page.evaluate(() => location.hash), { timeout: 5_000 }).toContain('p=');

  await page.locator('#perf-high').click();
  await settled(page, '10 cm');
  await expect(page.locator('#margin')).toHaveText('6 m');
  await expect(page.locator('#perf-preset')).toHaveText('High');
  expect(await page.evaluate(() => (window as any).__app.openingIsSolid('W-LD-S-1'))).toBe(true);
  await logReadout(page, 'high');

  await page.locator('#perf-medium').click();
  await settled(page, '12.5 cm');
  await logReadout(page, 'medium');

  // one field changed after a preset: Custom
  await page.locator('#perf-margin-3').click();
  await expect(page.locator('#perf-preset')).toHaveText('Custom');
  await settled(page, '12.5 cm');
  await expect(page.locator('#margin')).toHaveText('3 m');
  expect(errors).toEqual([]);
});

test('p= in the hash is applied before the first build; ?dx= still overrides resolution', async ({ page }) => {
  const errors = collectErrors(page);
  await ready(page, 'http://localhost:5179/#p=200.3.5.50');
  await expect(page.locator('#dx')).toHaveText('20 cm');
  await expect(page.locator('#margin')).toHaveText('3 m');
  await expect(page.locator('#perf-preset')).toHaveText('Low');
  expect(await page.evaluate(() => (window as any).__app.perf().rebuilds)).toBe(0);
  await ready(page, 'http://localhost:5179/?dx=0.15#p=200.3.5.50');
  await expect(page.locator('#dx')).toHaveText('15 cm');
  await expect(page.locator('#perf-res')).toHaveValue('0.15');
  // garbage p= falls back to the defaults without crashing
  await ready(page, 'http://localhost:5179/?dx=0.125#p=%%%junk');
  await expect(page.locator('#margin')).toHaveText('6 m');
  expect(errors).toEqual([]);
});

test('particle count: only the particles are re-allocated; 0 gives none', async ({ page }) => {
  const errors = collectErrors(page);
  await ready(page, 'http://localhost:5179/?dx=0.125');
  await page.locator('#smoke-everywhere').check();
  const stats = () => page.evaluate(() => (window as any).__debug.particleStats() as Promise<{ count: number }>);
  await expect.poll(async () => (await stats()).count, { timeout: 20_000 }).toBeGreaterThan(1000);
  const t0 = await num(page, 'simt');

  await page.locator('#perf-particles').fill('0');
  await expect(page.locator('#nparticles')).toHaveText('0', { timeout: REBUILD_MS });
  await expect.poll(async () => (await stats()).count, { timeout: 20_000 }).toBe(0);
  // not a grid rebuild: simulated time kept running
  expect(await num(page, 'simt')).toBeGreaterThanOrEqual(t0);
  expect(await page.evaluate(() => (window as any).__app.perf().rebuilds)).toBe(0);

  await page.locator('#perf-particles').fill('3000');
  await expect(page.locator('#nparticles')).toHaveText('3000', { timeout: REBUILD_MS });
  // smoke is on, so the new particles are seeded
  await expect.poll(async () => (await stats()).count, { timeout: 20_000 }).toBeGreaterThan(1000);
  expect((await stats()).count).toBeLessThanOrEqual(3000);
  expect(errors).toEqual([]);
});

test('rebuilds requested during a rebuild, with smoke and readbacks running, settle on the latest setting', async ({ page }) => {
  const errors = collectErrors(page);
  await ready(page, 'http://localhost:5179/?dx=0.125');
  await page.locator('#smoke-everywhere').check();
  await page.locator('#arrows').check();
  // One page task, so every request after the first is guaranteed to land while that rebuild runs.
  await page.evaluate(() => {
    (document.getElementById('perf-low') as HTMLButtonElement).click();
    (document.getElementById('perf-high') as HTMLButtonElement).click();
    const res = document.getElementById('perf-res') as HTMLSelectElement;
    res.value = '0.15';
    res.dispatchEvent(new Event('change'));
    const part = document.getElementById('perf-particles') as HTMLInputElement;
    part.value = '8000';
    part.dispatchEvent(new Event('change'));
  });
  await settled(page, '15 cm');
  const p = await page.evaluate(() => (window as any).__app.perf());
  console.log('after burst', p);
  expect(p.settings).toMatchObject({ resolution: 0.15, margin: 6, particles: 8000 });
  expect(p.effective).toMatchObject({ dx: 0.15, margin: 6, particles: 8000 });
  // the first request (Low) ran, then the queued ones ran once, together, with the latest settings
  expect(p.rebuilds).toBe(2);
  await expect.poll(() => page.evaluate(() => (window as any).__debug.glyphCount()), { timeout: 20_000 }).toBeGreaterThan(0);
  // smoke is still on, re-seeded into the new grid
  await expect.poll(async () => (await page.evaluate(() => (window as any).__debug.particleStats())).count, { timeout: 20_000 }).toBeGreaterThan(1000);
  expect(errors).toEqual([]);
});

test('2D resolution select is present but disabled until 2D mode', async ({ page }) => {
  await ready(page, 'http://localhost:5179/?dx=0.125');
  await expect(page.locator('#perf-res2d')).toBeDisabled();
  await expect(page.locator('#perf-res2d-note')).toHaveText('used in 2D mode');
});
