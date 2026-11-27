import { defineConfig } from "vitest/config";

/**
 * Mobile-only tests (apps/mobile/test). The native side (Capacitor plugins, the Android
 * BiometricVault) is replaced with fakes in each test; the wallet engine (@acf/core) is real.
 * Separate from vite.config.ts on purpose: tests import src/host/ directly, not through the
 * extension screens.
 */
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    testTimeout: 20_000,
  },
});
