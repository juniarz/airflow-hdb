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
