import { defineConfig } from '@playwright/test';

// WebGPU in headless Chrome on macOS (Apple Silicon): the stock `channel: 'chrome'`
// with --enable-unsafe-webgpu exposes a Metal-backed adapter in headless mode.
export default defineConfig({
  testDir: 'tests',
  timeout: 180_000,
  use: {
    channel: 'chrome',
    headless: true,
    launchOptions: { args: ['--enable-unsafe-webgpu'] },
  },
  webServer: {
    command: 'npx vite --port 5179 --strictPort',
    port: 5179,
    reuseExistingServer: true,
  },
});
