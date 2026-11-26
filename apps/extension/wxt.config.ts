import { defineConfig, type WxtUnimportOptions } from "wxt";

// `autoImport` is passed through to unimport but not in WXT's types.
const imports = { autoImport: false } as unknown as WxtUnimportOptions;

// https://wxt.dev/api/config.html
export default defineConfig({
  // Explicit imports everywhere. With auto-imports on, WXT also transforms the shared @acf/core
  // sources and injects WXT imports into them, which breaks the build.
  imports,
  manifest: {
    name: "ACF Wallet",
    description: "Self-custodial EVM and Bitcoin wallet. Keys stay on your device.",
    permissions: ["storage", "alarms", "sidePanel"],
    action: { default_title: "ACF Wallet" },
    content_security_policy: {
      extension_pages: "script-src 'self'; object-src 'self'",
    },
  },
});
