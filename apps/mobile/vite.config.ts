import { fileURLToPath } from "node:url";
import { defineConfig, normalizePath } from "vite";
import { extensionHost, hostGuard } from "./tooling/extension-host";

const here = (p: string) => normalizePath(fileURLToPath(new URL(p, import.meta.url)));

export default defineConfig({
  // extensionHost: runs the extension's screens with the Chrome modules swapped for src/host/.
  // hostGuard: fails the build if Chrome-only code still gets in. Both: tooling/extension-host.ts.
  plugins: [extensionHost(), hostGuard()],
  // Same logo and token images as the extension (/brand/piks.png, /tokens/acf.png).
  publicDir: "../extension/public",
  resolve: {
    alias: { "@acf/extension-ui": here("../extension/entrypoints/popup/main.ts") },
    dedupe: ["ethers"],
  },
  build: {
    target: "es2022",
    outDir: "dist",
    emptyOutDir: true,
  },
  server: {
    host: true,
    port: 5174,
    fs: { allow: [here("../../")] },
  },
});
