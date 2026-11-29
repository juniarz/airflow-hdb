import { expect, test, type Page } from '@playwright/test';

declare const gpuTests: Record<string, (opts?: any) => Promise<any>>;

async function open(page: Page) {
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log(`[browser ${m.type()}] ${m.text()}`); });
  await page.goto('http://localhost:5179/tests/gpu/harness.html');
  await page.waitForFunction(() => (window as any).gpuReady === true);
}

test('adapter available', async ({ page }) => {
  await open(page);
  const r = await page.evaluate(() => gpuTests.adapter());
  expect(r.ok).toBe(true);
});

test('rest: 1000 steps on flat grid, no wind', async ({ page }) => {
  await open(page);
  const r = await page.evaluate(() => gpuTests.rest());
  console.log('rest', JSON.stringify(r));
  expect(r.maxSpeed).toBeLessThan(1e-6);
  expect(r.massDrift).toBeLessThan(1e-5);
});

test('poiseuille: plates profile within 5%', async ({ page }) => {
  await open(page);
  const r = await page.evaluate(() => gpuTests.poiseuille());
  console.log('poiseuille', JSON.stringify(r));
  expect(r.maxRelError).toBeLessThan(0.05);
});

test('stability: 3 m/s SW, all open, 60 s simulated (30000 steps): no NaN/Inf', async ({ page }) => {
  test.setTimeout(600_000);
  await open(page);
  const r = await page.evaluate(() => gpuTests.stability({ speed: 3, fromDeg: 225, steps: 30000 }));
  console.log('stability', JSON.stringify(r));
  expect(r.nonFinite).toBe(0);
  expect(r.maxSpeedMs).toBeLessThan(15);
});

test('wind reaches indoors: after 5 s of SW 2.5 m/s, mean speed in bed2 at k=11 > 0.05 m/s', async ({ page }) => {
  await open(page);
  const r = await page.evaluate(() => gpuTests.indoorWind({ speed: 2.5, fromDeg: 225, seconds: 5, room: 'bed2', k: 11 }));
  console.log('indoorWind', JSON.stringify(r));
  expect(r.nonFinite).toBe(0);
  expect(r.meanSpeedMs).toBeGreaterThan(0.05);
});

test('toggleStorm: after 2000-step spin-up, toggle every opening 20 times over 2000 steps under 2.5 m/s', async ({ page }) => {
  await open(page);
  const r = await page.evaluate(() => gpuTests.toggleStorm({ speed: 2.5, fromDeg: 225, toggles: 20, steps: 2000, spinup: 2000 }));
  console.log('toggleStorm', JSON.stringify(r));
  expect(r.nonFinite).toBe(0);
  expect(r.massDrift).toBeLessThan(0.02);
});

test('wind direction change mid-run (225 -> 45 at step 2000), 2000 more steps: finite', async ({ page }) => {
  await open(page);
  const r = await page.evaluate(() => gpuTests.windChange({ speed: 2.5, fromDeg: 225, toDeg: 45, stepsBefore: 2000, stepsAfter: 2000 }));
  console.log('windChange', JSON.stringify(r));
  expect(r.changedCells).toBeGreaterThan(0);
  expect(r.nonFinite).toBe(0);
});

test('rest still passes with boundaries active (wind 0)', async ({ page }) => {
  await open(page);
  const r = await page.evaluate(() => gpuTests.rest({ boundaries: true }));
  console.log('rest+boundaries', JSON.stringify(r));
  expect(r.nonFinite).toBe(0);
  expect(r.maxSpeed).toBeLessThan(1e-6);
  expect(r.massDrift).toBeLessThan(1e-5);
});

test('first open of an initially closed door reinitialises at rho = 1 (D-BATH1, rested, no wind)', async ({ page }) => {
  await open(page);
  const r = await page.evaluate(() => gpuTests.firstOpen({ opening: 'D-BATH1' }));
  console.log('firstOpen', JSON.stringify(r));
  expect(r.cells).toBeGreaterThan(0);
  expect(r.maxRhoError).toBeLessThan(1e-3);
});

test('flux balance: SW 2.5 m/s, all open, 20 s spin-up: |net into flat| / total inflow < 0.05', async ({ page }) => {
  test.setTimeout(600_000);
  await open(page);
  const r = await page.evaluate(() => gpuTests.fluxBalance({ speed: 2.5, fromDeg: 225, spinup: 20, average: 2 }));
  console.log('fluxBalance', JSON.stringify(r));
  expect(r.inflow).toBeGreaterThan(0);
  expect(r.ratio).toBeLessThan(0.05);
});

test('fanJet: standing fan in still air, 10 s; speed 0.5 m ahead: L1 in [0.8,2.0], L3 in [2.5,4.5] m/s', async ({ page }) => {
  test.setTimeout(300_000);
  await open(page);
  const r = await page.evaluate(() => gpuTests.fanJet({ seconds: 10, ahead: 0.5 }));
  console.log('fanJet', JSON.stringify(r));
  expect(r.clearAheadM).toBeGreaterThanOrEqual(1.5);
  expect(r.nonFinite).toBe(0);
  expect(r.level1Ms).toBeGreaterThanOrEqual(0.8);
  expect(r.level1Ms).toBeLessThanOrEqual(2.0);
  expect(r.level3Ms).toBeGreaterThanOrEqual(2.5);
  expect(r.level3Ms).toBeLessThanOrEqual(4.5);
});

test('airconJet: main_bed aircon in still air, dx 0.1, 10 s per level; 3x3 mean 0.5 m along dir: L [0.8,2.2], M [1.5,3.5], H [2.5,4.5] m/s', async ({ page }) => {
  test.setTimeout(400_000);
  await open(page);
  const r = await page.evaluate(() => gpuTests.airconJet({ seconds: 10, ahead: 0.5 }));
  console.log('airconJet', JSON.stringify(r));
  expect(r.patchFluid).toBe(true);
  expect(r.nonFinite).toBe(0);
  expect(r.level1Ms).toBeGreaterThanOrEqual(0.8);
  expect(r.level1Ms).toBeLessThanOrEqual(2.2);
  expect(r.level2Ms).toBeGreaterThanOrEqual(1.5);
  expect(r.level2Ms).toBeLessThanOrEqual(3.5);
  expect(r.level3Ms).toBeGreaterThanOrEqual(2.5);
  expect(r.level3Ms).toBeLessThanOrEqual(4.5);
});

test('fanInWall: fan disc overlapping a wall, 2000 steps: finite, SOLID cells unchanged in field', async ({ page }) => {
  await open(page);
  const r = await page.evaluate(() => gpuTests.fanInWall({ steps: 2000 }));
  console.log('fanInWall', JSON.stringify(r));
  expect(r.discSolid).toBeGreaterThan(0);
  expect(r.discFluid).toBeGreaterThan(0);
  expect(r.nonFinite).toBe(0);
  expect(r.solidChanged).toBe(0);
  expect(r.maxSpeedMs).toBeGreaterThan(0.1); // the fan did push the air on the fluid side
});

test('stability({wind: 5, fans: 3}): 5 m/s SW + 3 level-3 standing fans, 20 s: finite', async ({ page }) => {
  test.setTimeout(600_000);
  await open(page);
  const r = await page.evaluate(() => gpuTests.stability({ speed: 5, fromDeg: 225, steps: 10000, fans: 3, margin: 6 }));
  console.log('stability(wind 5, fans 3)', JSON.stringify(r));
  expect(r.fans).toBe(3);
  expect(r.margin).toBe(6);
  expect(r.nonFinite).toBe(0);
});

test('stability at the app configuration: dx 0.125, margin 6, SW 2.5 m/s, all open, 20 s simulated: finite', async ({ page }) => {
  test.setTimeout(600_000);
  await open(page);
  const r = await page.evaluate(() => gpuTests.stability({ speed: 2.5, fromDeg: 225, seconds: 20, margin: 6, dx: 0.125 }));
  console.log('stability(app config)', JSON.stringify(r));
  expect(r.dx).toBe(0.125);
  expect(r.margin).toBe(6);
  expect(r.simulatedS).toBeGreaterThanOrEqual(20 - 1e-6);
  expect(r.nonFinite).toBe(0);
  expect(Number.isFinite(r.maxIndoorSpeedMs)).toBe(true);
  expect(r.maxSpeedMs).toBeLessThan(15);
});

test('closing an opening under wind leaves its new SOLID cells at rho = 1, u = 0 (W-LD-S-2, SW 2.5, 2000 steps)', async ({ page }) => {
  await open(page);
  const r = await page.evaluate(() => gpuTests.closeToSolid({ opening: 'W-LD-S-2', speed: 2.5, fromDeg: 225, steps: 2000 }));
  console.log('closeToSolid', JSON.stringify(r));
  expect(r.cells).toBeGreaterThan(0);
  expect(r.maxRhoDeviationBefore).toBeGreaterThan(1e-4); // the old field was not already at rho = 1
  expect(r.maxRhoError).toBe(0);
  expect(r.maxU).toBe(0);
});

// Threshold from the mixing estimate: the calibrated High outlet moves ~0.34 m3/s into main_bed's ~37 m3 of air,
// so even instant perfect mixing gives at most 1 - exp(-30 * 0.34 / 37) ~ 24% after 30 s (measured 16.8%,
// lower because the jet re-entrains its own cool air). The plan's original > 50% was physically unreachable.
test('coolRoom: closed main_bed, aircon High, still air, 30 s: main_bed Cool % > 10, bed2 < 1', async ({ page }) => {
  test.setTimeout(600_000);
  await open(page);
  const r = await page.evaluate(() => gpuTests.coolRoom({ seconds: 30, every: 5 }));
  console.log('coolRoom', JSON.stringify(r));
  expect(r.sources).toBeGreaterThan(0);
  expect(r.nonFinite).toBe(0);
  expect(r.solidNonZero).toBe(0);
  expect(r.min).toBeGreaterThanOrEqual(0);
  expect(r.max).toBeLessThanOrEqual(1);
  expect(r.cool.main_bed).toBeGreaterThan(10);
  expect(r.cool.bed2).toBeLessThan(1);
});

test('coolBounds: margin 6, SW 5 m/s, all open, aircon High in living_dining, 20 s: every c finite and in [0, 1]', async ({ page }) => {
  test.setTimeout(600_000);
  await open(page);
  const r = await page.evaluate(() => gpuTests.coolBounds({ seconds: 20, speed: 5, fromDeg: 225, margin: 6, room: 'living_dining' }));
  console.log('coolBounds', JSON.stringify(r));
  expect(r.sources).toBeGreaterThan(0);
  expect(r.fieldNonFinite).toBe(0);
  expect(r.nonFinite).toBe(0);
  expect(r.solidNonZero).toBe(0);
  expect(r.min).toBeGreaterThanOrEqual(0);
  expect(r.max).toBeLessThanOrEqual(1);
});
