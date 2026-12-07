import { defineConfig, type WxtUnimportOptions } from "wxt";

// `autoImport` is passed through to unimport but not in WXT's types.
const imports = { autoImport: false } as unknown as WxtUnimportOptions;

// https://wxt.dev/api/config.html
export default defineConfig({
  // Explicit imports everywhere. With auto-imports on, WXT also transforms the shared @acf/core
  // sources and injects WXT imports into them, which breaks the build.
  imports,
  manifest: {
    name: "PIKS",
    description: "Self-custodial EVM and Bitcoin wallet. Keys stay on your device.",
    permissions: ["storage", "alarms", "sidePanel"],
    action: { default_title: "PIKS" },
    content_security_policy: {
      extension_pages: "script-src 'self'; object-src 'self'",
    },
    // Team test builds only: the Chrome Web Store item's PUBLIC key, so an unpacked copy gets the
    // store's extension ID on every computer (the PIKS API allows that ID). Never set for store uploads.
    ...(process.env.PIKS_MANIFEST_KEY ? { key: process.env.PIKS_MANIFEST_KEY } : {}),
  },
});
