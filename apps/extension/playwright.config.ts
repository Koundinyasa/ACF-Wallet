import { defineConfig } from "@playwright/test";

/**
 * End-to-end tests with the real extension loaded into Chrome.
 * Run `pnpm test:e2e` (builds a debug build first).
 * Set CHROME_PATH to use a specific Chrome/Chromium; branded Chrome 137+ ignores --load-extension,
 * so use Chromium or "Chrome for Testing".
 */
export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  workers: 1,
  reporter: [["list"]],
  webServer: {
    command: "node ../test-dapp/serve.mjs",
    url: "http://127.0.0.1:5173",
    reuseExistingServer: true,
  },
});
