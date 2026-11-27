import { existsSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  BROWSER_SHIM,
  REDIRECTS,
  findChromeApis,
  forbiddenModules,
  missingRedirectSources,
} from "../tooling/extension-host";

/**
 * The build-time swap of the extension's Chrome modules (tooling/extension-host.ts) and the check
 * that fails `vite build` when Chrome-only code gets into the app.
 */
describe("module swap", () => {
  test("every swapped extension file and its mobile version exist", () => {
    expect(missingRedirectSources()).toEqual([]);
    for (const target of [...Object.values(REDIRECTS), BROWSER_SHIM]) expect(existsSync(target), target).toBe(true);
  });

  test("a renamed extension file is reported", () => {
    const [first] = Object.keys(REDIRECTS);
    expect(missingRedirectSources((p) => p !== first)).toEqual([first]);
  });
});

describe("Chrome API check", () => {
  test.each([
    ["browser.runtime.sendMessage({type})", "runtime.sendMessage"],
    ["e.runtime.onMessage.addListener(f)", "runtime.onMessage"],
    ["await r.tabs.create({url})", "tabs.create"],
    ["(await b.windows.getCurrent()).id", "windows.getCurrent"],
    ["t.action.setPopup({popup:''})", "action.setPopup"],
    ["n.sidePanel.open({windowId})", "sidePanel.open"],
    ["chrome.storage.local.get()", "chrome.storage"],
  ])("finds %s in minified code", (code, api) => {
    expect(findChromeApis(code)).toContain(api);
  });

  test("lists each call once, sorted", () => {
    expect(findChromeApis("a.runtime.sendMessage();b.tabs.query();c.runtime.sendMessage()")).toEqual([
      "runtime.sendMessage",
      "tabs.query",
    ]);
  });

  test("ordinary app code isn't flagged", () => {
    const code = [
      "const runtime = 3; tabs.length; windows.forEach(f);",
      "provider.send('eth_sendTransaction', [tx]);",
      "storage.local.get('ui:theme'); el.action = 'submit';",
      "window.postMessage(msg, '*');",
    ].join("\n");
    expect(findChromeApis(code)).toEqual([]);
  });

  test("bundling an extension original or wxt itself is reported", () => {
    const [original] = Object.keys(REDIRECTS);
    const ids = [
      original!,
      "C:/repo/node_modules/.pnpm/wxt@0.20.0/node_modules/wxt/dist/browser.mjs",
      "/repo/node_modules/wxt/dist/index.mjs",
      "/repo/apps/mobile/src/host/api-client.ts",
      "/repo/apps/extension/lib/draft.ts",
    ];
    expect(forbiddenModules(ids)).toEqual(ids.slice(0, 3));
  });

  test("Windows backslash paths are matched too", () => {
    const [original] = Object.keys(REDIRECTS);
    expect(forbiddenModules([original!.replaceAll("/", "\\")])).toHaveLength(1);
  });
});
