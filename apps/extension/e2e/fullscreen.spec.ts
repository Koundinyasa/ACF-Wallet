import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect, test } from "@playwright/test";

const here = dirname(fileURLToPath(import.meta.url));
const EXT = join(here, "../.output/chrome-mv3");
const DAPP = "http://127.0.0.1:5173";

// Own browser: headless Chrome can't reliably leave full screen again, so nothing else shares it.
test("full-screen browser: a dApp request opens as a tab in that window (macOS can't show a popup over full screen)", async () => {
  const context = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "acf-e2e-fs-")), {
    executablePath: process.env.CHROME_PATH || undefined,
    headless: false,
    args: ["--headless=new", `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  try {
    const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${new URL(sw.url()).host}/popup.html`);
    await popup.click("#tab-import");
    await popup.fill("#imp-phrase", "test test test test test test test test test test test junk");
    await popup.fill("#imp-pw", "e2e-password-123");
    await popup.fill("#imp-pw2", "e2e-password-123");
    await popup.click("#import");
    await popup.waitForSelector("#act-send", { timeout: 20_000 });
    await popup.close();

    const page = await context.newPage();
    await page.goto(DAPP);
    await expect(page.locator("#wallets")).toContainText("PIKS");
    const cdp = await context.newCDPSession(page);
    const { windowId } = await cdp.send("Browser.getWindowForTarget");
    await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "fullscreen" } });

    const [approval] = await Promise.all([
      context.waitForEvent("page", (p) => p.url().includes("/approval.html")),
      page.click("#connect"),
    ]);
    expect(approval.url()).toContain("tab=1");
    // A tab in the dApp's own window, not a separate popup window.
    const where = await approval.evaluate(async () => ({
      type: (await chrome.windows.getCurrent()).type,
      popups: (await chrome.windows.getAll({ windowTypes: ["popup"] })).length,
    }));
    expect(where).toEqual({ type: "normal", popups: 0 });
    await approval.waitForSelector("#approve");
    const closed = approval.waitForEvent("close"); // the tab closes itself when done
    await approval.click("#approve");
    await expect(page.locator("#account")).toHaveText(/^0x[0-9a-fA-F]{40}$/);
    await closed;
  } finally {
    await Promise.race([context.close(), new Promise((r) => setTimeout(r, 5_000))]);
  }
});
