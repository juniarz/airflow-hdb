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
