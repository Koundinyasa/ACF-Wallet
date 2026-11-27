import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { normalizePath, type Plugin } from "vite";

const here = (p: string) => normalizePath(fileURLToPath(new URL(p, import.meta.url)));
const EXT = here("../../extension/");
const HOST = here("../src/host/");

/**
 * The mobile app runs the extension's wallet screens (apps/extension/entrypoints/popup/main.ts)
 * unchanged. Only the modules that talk to Chrome are swapped for mobile versions:
 *
 *   wxt/browser            -> src/host/browser.ts        (storage only; no tabs, windows, side panel)
 *   lib/api-client.ts      -> src/host/api-client.ts     (calls the in-app wallet, not a service worker)
 *   lib/view-mode.ts       -> src/host/view-mode.ts      (viewMode = "mobile")
 *   lib/passkey-client.ts  -> src/host/passkey-client.ts (no WebAuthn passkeys in the Android WebView)
 */
export const BROWSER_SHIM = `${HOST}browser.ts`;
export const REDIRECTS: Readonly<Record<string, string>> = {
  [`${EXT}lib/api-client.ts`]: `${HOST}api-client.ts`,
  [`${EXT}lib/view-mode.ts`]: `${HOST}view-mode.ts`,
  [`${EXT}lib/passkey-client.ts`]: `${HOST}passkey-client.ts`,
};

/** Swaps the extension's Chrome modules for the mobile ones (see REDIRECTS). */
export function extensionHost(): Plugin {
  return {
    name: "acf-mobile-host",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (source === "wxt/browser") return BROWSER_SHIM;
      if (!importer || !normalizePath(importer).startsWith(EXT)) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      return resolved ? (REDIRECTS[normalizePath(resolved.id)] ?? null) : null;
    },
  };
}

// ----------------------------------------------------------------------------- build check

/**
 * Chrome extension calls that don't exist in the app. Property names survive minification, so
 * `browser.runtime.sendMessage(...)` still shows up as `x.runtime.sendMessage` in the bundle.
 */
export const CHROME_API_PATTERNS: readonly RegExp[] = [
  /\bchrome\.(runtime|storage|tabs|windows|action|sidePanel|scripting)\b/,
  /\.runtime\.(sendMessage|onMessage|onConnect|connect|getURL|openOptionsPage)\b/,
  /\.tabs\.(create|query|update|sendMessage)\b/,
  /\.windows\.(create|getCurrent|update)\b/,
  /\.action\.(setPopup|setBadgeText|setBadgeBackgroundColor|openPopup)\b/,
  /\.sidePanel\.(open|setOptions|setPanelBehavior)\b/,
];

/** The Chrome calls found in some bundled code (empty when there are none). */
export function findChromeApis(code: string): string[] {
  const found = new Set<string>();
  for (const pattern of CHROME_API_PATTERNS) {
    const global = new RegExp(pattern.source, "g");
    for (const m of code.matchAll(global)) found.add(m[0].replace(/^\./, ""));
  }
  return [...found].sort();
}

/** Extension files listed in REDIRECTS that no longer exist (moved or renamed). */
export function missingRedirectSources(exists: (path: string) => boolean = existsSync): string[] {
  return Object.keys(REDIRECTS).filter((p) => !exists(p));
}

/** Bundled modules that must have been swapped out: the extension originals, or wxt itself. */
export function forbiddenModules(moduleIds: readonly string[]): string[] {
  return moduleIds
    .map((id) => normalizePath(id))
    .filter((id) => id in REDIRECTS || /\/node_modules\/(\.pnpm\/[^/]+\/node_modules\/)?wxt\//.test(id));
}

/**
 * Fails `vite build` if Chrome-only extension code got into the app. Without it, renaming or
 * splitting one of the extension's lib files would still build, and the app would break at runtime
 * (for example, every wallet call would go to a `browser.runtime.sendMessage` that doesn't exist).
 */
export function hostGuard(): Plugin {
  return {
    name: "acf-mobile-host-guard",
    apply: "build",
    buildStart() {
      const missing = missingRedirectSources();
      if (missing.length) {
        this.error(
          `These extension files are swapped for mobile versions but no longer exist:\n  ${missing.join("\n  ")}\n` +
            "Update REDIRECTS in apps/mobile/tooling/extension-host.ts to their new names.",
        );
      }
    },
    generateBundle(_options, bundle) {
      const problems: string[] = [];
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk") continue;
        for (const id of forbiddenModules(chunk.moduleIds)) problems.push(`${chunk.fileName}: bundles ${id}`);
        const apis = findChromeApis(chunk.code);
        if (apis.length) problems.push(`${chunk.fileName}: calls ${apis.join(", ")}`);
      }
      if (problems.length) {
        this.error(
          `Chrome extension code got into the mobile app:\n  ${problems.join("\n  ")}\n` +
            "Give the module a mobile version in src/host/ and add it to REDIRECTS in apps/mobile/tooling/extension-host.ts.",
        );
      }
    },
  };
}
