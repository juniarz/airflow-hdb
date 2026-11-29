import { expect, test, type Page } from '@playwright/test';

const ready = async (page: Page) => {
  await expect
    .poll(async () => parseFloat((await page.locator('#mlups').textContent()) ?? '') || 0, { timeout: 20_000 })
    .toBeGreaterThan(0);
};
const client = (page: Page, x: number, y: number, z = 0) =>
  page.evaluate(([a, b, c]) => (window as any).__app.planToClient(a, b, c) as { x: number; y: number }, [x, y, z]);
const solid = (page: Page, p: [number, number, number]) => page.evaluate((q) => (window as any).__app.isCellSolid(q) as boolean, p);
const blocks = (page: Page) => page.evaluate(() => (window as any).__app.getScenario().furniture as any[]);

test('furniture: add a bed in main_bed, edit its height, drag and rotate it, and restore it after a reload', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto('http://localhost:5179/');
  await ready(page);
  await page.evaluate(() => (window as any).__app.setView('top'));
  const openBefore = await page.evaluate(() => (window as any).__app.getScenario().open);

  // add a Bed preset in main_bed
  await page.locator('#furn-preset').selectOption('bed');
  await page.locator('#furn-add').click();
  await expect(page.locator('#furn-hint')).toContainText('Bed (queen)');
  const at = await client(page, 1.6, 2.4);
  await page.mouse.click(at.x, at.y);
  const row = page.locator('#furn-list .furn-row');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Bed (queen)');
  expect(await page.evaluate(() => (window as any).__app.furnitureCount())).toBe(1);
  let [b] = await blocks(page);
  expect(b).toMatchObject({ preset: 'bed', length: 2, width: 1.5, height: 0.5, bottom: 0, rotationDeg: 0 });
  expect(Math.abs(b.x - 1.6)).toBeLessThan(0.05);
  expect(Math.abs(b.y - 2.4)).toBeLessThan(0.05);
  expect(await solid(page, [b.x, b.y, 0.3])).toBe(true);
  expect(await solid(page, [b.x, b.y, 0.8])).toBe(false);
  await expect(row).toHaveClass(/selected/);

  // edit its height: the mesh and the solver cells follow
  await row.locator('.furn-height').fill('1');
  await row.locator('.furn-height').press('Enter');
  await expect.poll(async () => (await blocks(page))[0].height).toBe(1);
  expect(await page.evaluate((id) => (window as any).__debug.blockMesh(id).height, b.id)).toBeCloseTo(1, 6);
  expect(await solid(page, [b.x, b.y, 0.8])).toBe(true);
  expect(await solid(page, [b.x, b.y, 1.2])).toBe(false);
  // an invalid value is refused with a toast and reverted
  await row.locator('.furn-x').fill('-3');
  await row.locator('.furn-x').press('Enter');
  await expect(page.locator('.toast')).toContainText('inside the flat');
  await expect(row.locator('.furn-x')).toHaveValue(String(b.x));

  // drag-move it: x and y change, and the cells move with it
  const from = await client(page, b.x, b.y, 1);
  const to = await client(page, b.x + 0.4, b.y + 0.5, 1);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 5 });
  await page.mouse.move(to.x, to.y, { steps: 5 });
  await page.mouse.up();
  const old = b;
  [b] = await blocks(page);
  expect(b.x - old.x).toBeGreaterThan(0.3);
  expect(b.y - old.y).toBeGreaterThan(0.4);
  expect(await solid(page, [old.x + 1.15, old.y, 0.5])).toBe(true); // just past the old +x end
  expect(await solid(page, [old.x - 0.9, old.y - 0.6, 0.5])).toBe(false); // the old -x, -y corner is free again
  expect(await page.evaluate(() => (window as any).__app.getScenario().open)).toEqual(openBefore); // no opening toggled
  expect(await page.evaluate(() => (window as any).__app.getScenario().fans)).toHaveLength(0);

  // rotate it with the corner handle: a quarter turn snaps to 90
  const hx = b.x + b.length / 2, hy = b.y + b.width / 2; // the handle's corner at rotation 0
  const r = Math.hypot(b.length / 2, b.width / 2), phi = Math.atan2(b.width, b.length);
  const hz = b.bottom + b.height + 0.09;
  const h0 = await client(page, hx, hy, hz);
  await page.mouse.move(h0.x, h0.y);
  await page.mouse.down();
  for (const t of [0.25, 0.5, 0.75, 1]) {
    const a = phi + (t * Math.PI) / 2 + 0.05;
    const p = await client(page, b.x + r * Math.cos(a), b.y + r * Math.sin(a), b.bottom + b.height);
    await page.mouse.move(p.x, p.y, { steps: 3 });
  }
  await page.mouse.up();
  [b] = await blocks(page);
  expect(b.rotationDeg).toBe(90);
  await expect(row.locator('.furn-rotationDeg')).toHaveValue('90');

  // reload: the block comes back from the URL
  await page.waitForTimeout(600);
  await expect.poll(() => page.evaluate(() => location.hash), { timeout: 5_000 }).toMatch(/^#s=/);
  await page.reload();
  await ready(page);
  expect(await blocks(page)).toEqual([b]);
  await expect(page.locator('#furn-list .furn-row')).toHaveCount(1);
  expect(await solid(page, [b.x, b.y, 0.8])).toBe(true);
  expect(errors).toEqual([]);
});
