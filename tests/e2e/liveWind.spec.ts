import { expect, test } from '@playwright/test';

const ready = async (page: import('@playwright/test').Page) => {
  await page.goto('http://localhost:5179/');
  await expect
    .poll(async () => parseFloat((await page.locator('#mlups').textContent()) ?? '') || 0, { timeout: 20_000 })
    .toBeGreaterThan(0);
};

// Fixture payloads (trimmed from real API responses).
const DIR_PAYLOAD = {
  code: 0,
  data: {
    stations: [
      { id: 'S108', deviceId: 'S108', name: 'Marina Barrage', location: { latitude: 1.2799, longitude: 103.8703 } },
      { id: 'S109', deviceId: 'S109', name: 'Ang Mo Kio Avenue 5', location: { latitude: 1.3793, longitude: 103.85 } },
    ],
    readings: [
      {
        timestamp: '2026-11-29T18:29:00+08:00',
        data: [
          { stationId: 'S108', value: 87 },
          { stationId: 'S109', value: 115 },
        ],
      },
    ],
  },
};

const SPEED_PAYLOAD = {
  code: 0,
  data: {
    stations: [
      { id: 'S108', deviceId: 'S108', name: 'Marina Barrage', location: { latitude: 1.2799, longitude: 103.8703 } },
      { id: 'S109', deviceId: 'S109', name: 'Ang Mo Kio Avenue 5', location: { latitude: 1.3793, longitude: 103.85 } },
    ],
    readings: [
      {
        timestamp: '2026-11-29T18:29:00+08:00',
        data: [
          { stationId: 'S108', value: 1.9 },
          { stationId: 'S109', value: 2.5 },
        ],
      },
    ],
  },
};

const OPEN_METEO_PAYLOAD = {
  latitude: 1.3521,
  longitude: 103.8198,
  generationtime_ms: 0.268,
  utc_offset_seconds: 0,
  timezone: 'GMT',
  timezone_abbreviation: 'GMT',
  elevation: 46.0,
  current_units: { time: 'iso8601', interval: 'seconds', wind_speed_10m: 'm/s', wind_direction_10m: 'degrees' },
  current: { time: '2026-11-29T10:30', interval: 900, wind_speed_10m: 3.2, wind_direction_10m: 225 },
};

test.describe('live wind panel', () => {
  test('fetch from data.gov.sg sets the dial and speed', async ({ page }) => {
    await ready(page);

    // Route both data.gov.sg endpoints to fixture data.
    await page.route('**/api/wind-direction', (route) => route.fulfill({ json: DIR_PAYLOAD }));
    await page.route('**/api/wind-speed', (route) => route.fulfill({ json: SPEED_PAYLOAD }));

    // Clear persisted state.
    await page.evaluate(() => {
      const keys = ['lw_source', 'lw_station', 'lw_lat', 'lw_lon', 'lw_factor', 'lw_auto'];
      keys.forEach((k) => localStorage.removeItem(k));
    });
    await expect
      .poll(async () => parseFloat((await page.locator('#mlups').textContent()) ?? '') || 0, { timeout: 20_000 })
      .toBeGreaterThan(0);

    // Click fetch (default source is data.gov.sg, default station should be the first one).
    await page.locator('#lw-fetch').click();
    // Wait for a specific reading to appear in status (more reliable than checking "Fetching" gone).
    await expect(page.locator('#lw-status')).toContainText('87°');

    // The reading applies through setScenario: dial and speed update.
    // 87° direction, 1.9 knots × 0.5144 = 0.97736 m/s (facade factor 0.6 → 0.586).
    const scenario = await page.evaluate(() => (window as any).__app.getScenario());
    expect(scenario.windFromDeg).toBe(87);
    // Speed is 1.9 × 0.5144 × 0.6 ≈ 0.586 m/s after facade factor.
    expect(scenario.windSpeed).toBeCloseTo(0.586, 2);

    // Also verify via UI elements.
    await expect(page.locator('#compass')).toHaveAttribute('data-deg', '87');
    const degText = await page.locator('#wind-deg').textContent();
    expect(Number(degText)).toBe(87);

    // Status line shows the reading info.
    await expect(page.locator('#lw-status')).toContainText('S108');
  });

  test('error leaves wind unchanged and shows a message', async ({ page }) => {
    await ready(page);

    // Route to simulate an API error.
    await page.route('**/api/wind-direction', (route) => route.fulfill({ status: 500 }));
    await page.route('**/api/wind-speed', (route) => route.fulfill({ status: 500 }));

    // Clear persisted state.
    await page.evaluate(() => {
      const keys = ['lw_source', 'lw_station', 'lw_lat', 'lw_lon', 'lw_factor', 'lw_auto'];
      keys.forEach((k) => localStorage.removeItem(k));
    });

    // Record the wind before.
    const before = await page.evaluate(() => ({
      fromDeg: (window as any).__app.getScenario().windFromDeg,
      speed: (window as any).__app.getScenario().windSpeed,
    }));

    await page.locator('#lw-fetch').click();
    await expect(page.locator('#lw-status')).toContainText('Error');

    // Wind should be unchanged.
    const after = await page.evaluate(() => ({
      fromDeg: (window as any).__app.getScenario().windFromDeg,
      speed: (window as any).__app.getScenario().windSpeed,
    }));
    expect(after.fromDeg).toBe(before.fromDeg);
    expect(after.speed).toBe(before.speed);
  });

  test('manual wind change turns auto-refresh off', async ({ page }) => {
    await ready(page);

    // Route to simulate success so auto-refresh would be active.
    await page.route('**/api/wind-direction', (route) => route.fulfill({ json: DIR_PAYLOAD }));
    await page.route('**/api/wind-speed', (route) => route.fulfill({ json: SPEED_PAYLOAD }));

    // Clear persisted state.
    await page.evaluate(() => {
      const keys = ['lw_source', 'lw_station', 'lw_lat', 'lw_lon', 'lw_factor', 'lw_auto'];
      keys.forEach((k) => localStorage.removeItem(k));
    });

    // Fetch once to establish a reading (which would enable auto-refresh).
    await page.locator('#lw-fetch').click();
    await expect(page.locator('#lw-auto')).toBeChecked();

    // Now manually change the wind dial by dragging it to 180°.
    const compass = page.locator('#compass');
    const box = await compass.boundingBox();
    // Drag from center toward south (bottom) to set ~180°.
    await compass.dragTo(compass, {
      targetPosition: { x: 0, y: box!.height * 0.9 },
    });

    // Auto-refresh should be off now.
    await expect(page.locator('#lw-auto')).not.toBeChecked();
  });

  test('Open-Meteo source sets wind from coordinates', async ({ page }) => {
    await ready(page);

    // Route Open-Meteo endpoint.
    await page.route('**/v1/forecast*', (route) => route.fulfill({ json: OPEN_METEO_PAYLOAD }));

    // Clear persisted state.
    await page.evaluate(() => {
      const keys = ['lw_source', 'lw_station', 'lw_lat', 'lw_lon', 'lw_factor', 'lw_auto'];
      keys.forEach((k) => localStorage.removeItem(k));
    });

    // Switch source to Open-Meteo.
    await page.locator('#lw-source').selectOption('openmeteo');
    await expect(page.locator('#lw-coords')).toBeVisible();

    // Fetch.
    await page.locator('#lw-fetch').click();
    // Wait for a specific reading to appear.
    await expect(page.locator('#lw-status')).toContainText('225°');

    const scenario = await page.evaluate(() => (window as any).__app.getScenario());
    expect(scenario.windFromDeg).toBe(225);
    expect(scenario.windSpeed).toBeCloseTo(3.2 * 0.6, 2); // facade factor applied
  });

  test('facade factor slider adjusts the applied speed', async ({ page }) => {
    await ready(page);

    await page.route('**/api/wind-direction', (route) => route.fulfill({ json: DIR_PAYLOAD }));
    await page.route('**/api/wind-speed', (route) => route.fulfill({ json: SPEED_PAYLOAD }));

    // Clear persisted state.
    await page.evaluate(() => {
      const keys = ['lw_source', 'lw_station', 'lw_lat', 'lw_lon', 'lw_factor', 'lw_auto'];
      keys.forEach((k) => localStorage.removeItem(k));
    });

    // Fetch with default factor 0.6 → 1.9 × 0.5144 × 0.6 ≈ 0.586.
    await page.locator('#lw-fetch').click();
    await expect(page.locator('#lw-status')).not.toContainText('Fetching');
    const s1 = await page.evaluate(() => (window as any).__app.getScenario().windSpeed);

    // Change factor to 1.0 using evaluate + input event dispatch.
    const beforeFactor = await page.evaluate(() => {
      const slider = document.querySelector('#lw-factor') as HTMLInputElement;
      slider.value = '1';
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      return slider.value;
    });

    // Fetch again — should use new factor.
    await page.locator('#lw-fetch').click();
    // Wait for fetch to complete (status changes from "Fetching…").
    await expect(page.locator('#lw-status')).not.toContainText('Fetching');
    const s2 = await page.evaluate(() => (window as any).__app.getScenario().windSpeed);

    expect(s2).toBeCloseTo(1.9 * 0.5144, 2); // no facade reduction
    expect(s2).toBeGreaterThan(s1);
  });
});
