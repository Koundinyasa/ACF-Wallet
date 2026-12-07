import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";

const here = dirname(fileURLToPath(import.meta.url));
const EXT = join(here, "../.output/chrome-mv3");
const DAPP = "http://127.0.0.1:5173";
const PASSWORD = "e2e-password-123";

let context: BrowserContext;
let extensionId: string;

test.beforeAll(async () => {
  context = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "acf-e2e-")), {
    executablePath: process.env.CHROME_PATH || undefined,
    headless: false,
    args: ["--headless=new", `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  extensionId = new URL(sw.url()).host;
});

test.afterAll(async () => context?.close());

/** Waits for the approval window the service worker opens, then clicks a button in it. */
async function inApprovalWindow(trigger: () => Promise<unknown>, button: "#approve" | "#reject"): Promise<Page> {
  const [approval] = await Promise.all([
    context.waitForEvent("page", (p) => p.url().includes("/approval.html")),
    trigger(),
  ]);
  await approval.waitForSelector(button);
  await approval.click(button);
  return approval;
}

test("onboarding in the popup: create wallet, 18 words, confirm backup", async () => {
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await popup.fill("#new-pw", PASSWORD);
  await popup.fill("#new-pw2", PASSWORD);
  await popup.click("#create");

  // Key derivation (PBKDF2, 600k rounds) runs in the service worker before the words appear.
  await expect(popup.locator("#words span")).toHaveCount(18, { timeout: 15_000 });
  const words = await popup.locator("#words span").allInnerTexts();
  const byIndex = words.map((w) => w.replace(/^\d+\s*/, "").trim());
  // Step 1 -> reveal, Continue; step 2 -> tap the missing words into the blanks (like MetaMask).
  await popup.click("#reveal");
  await popup.click("#backup-next");

  const blanks = (await popup.locator("[data-blank]").evaluateAll((els) => els.map((e) => Number((e as HTMLElement).dataset.blank))));
  expect(blanks).toHaveLength(4);
  const tap = async (word: string) => popup.locator(".word-choice:not([disabled])", { hasText: new RegExp(`^${word}$`) }).first().click();
  const needed = blanks.map((i) => byIndex[i]!);

  // Wrong order first (only when the words differ): an error, and the wrong blanks are marked.
  if (new Set(needed).size === needed.length) {
    for (const w of [...needed].reverse()) await tap(w);
    await popup.click("#confirm");
    await expect(popup.locator("[data-error]")).toContainText("wrong place");
    await expect(popup.locator("[data-blank].invalid").first()).toBeVisible();
    // Tapping a filled blank puts its word back.
    for (const i of blanks) await popup.click(`[data-blank="${i}"]`);
    await expect(popup.locator(".word-choice:not([disabled])")).toHaveCount(4);
  }
  for (const w of needed) await tap(w);
  await popup.click("#confirm");
  await expect(popup.locator("#address")).toHaveAttribute("data-address", /^0x[0-9a-fA-F]{40}$/);
  await popup.close();
});

test("dApp discovers the wallet via EIP-6963 and connects after approval", async () => {
  const page = await context.newPage();
  await page.goto(DAPP);
  await expect(page.locator("#wallets")).toContainText("PIKS");
  await expect(page.locator("#chain")).toHaveText(/^0x/);

  await inApprovalWindow(() => page.click("#connect"), "#approve");
  await expect(page.locator("#account")).toHaveText(/^0x[0-9a-fA-F]{40}$/);
  await expect(page.locator("#log")).toContainText("eth_requestAccounts");

  // Already connected: eth_accounts returns without a prompt.
  await page.click("#accounts");
  await expect(page.locator("#log")).toContainText(/eth_accounts: \["0x/);
});

test("personal_sign: approve returns a signature, reject returns 4001", async () => {
  const page = context.pages().find((p) => p.url().startsWith(DAPP))!;

  await inApprovalWindow(() => page.click("#sign"), "#approve");
  await expect(page.locator("#log")).toContainText(/personal_sign: 0x[0-9a-f]{130}/);

  await inApprovalWindow(() => page.click("#sign"), "#reject");
  await expect(page.locator("#log")).toContainText('"code":4001');
});

test("typed data signature and blocked eth_sign", async () => {
  const page = context.pages().find((p) => p.url().startsWith(DAPP))!;
  await inApprovalWindow(() => page.click("#typed"), "#approve");
  await expect(page.locator("#log")).toContainText(/eth_signTypedData_v4: 0x[0-9a-f]{130}/);

  await page.click("#badsign");
  await expect(page.locator("#log")).toContainText('"code":4200');
});

test("connected site shows in the popup and can be disconnected", async () => {
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await popup.click("#nav-sites");
  await expect(popup.locator("#sites")).toContainText(new URL(DAPP).host);
  await popup.click(`[data-origin="${DAPP}"]`);
  await expect(popup.locator("#sites")).toContainText("No dApps connected");

  const page = context.pages().find((p) => p.url().startsWith(DAPP))!;
  await page.click("#accounts");
  await expect(page.locator("#log")).toContainText("eth_accounts: []");
});

test("side panel open: dApp requests show in the panel, not a second window; closing it cancels", async () => {
  const page = context.pages().find((p) => p.url().startsWith(DAPP))!;
  await inApprovalWindow(() => page.click("#connect"), "#approve"); // the previous test disconnected the site
  // The side panel page (same window as the dApp; a real panel needs a toolbar click).
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  await panel.waitForSelector("#app .screen");
  await page.bringToFront();
  let windows = 0;
  const count = (p: Page) => void (p.url().includes("/approval.html") && windows++);
  context.on("page", count);

  await page.click("#sign");
  await panel.waitForURL(/approval\.html\?panel=1/);
  await panel.click("#approve");
  await expect(page.locator("#log")).toContainText(/personal_sign: 0x[0-9a-f]{130}/);
  await panel.waitForURL(/sidepanel\.html/); // back to the wallet

  // Closing the panel while a request waits = Cancel (like closing the approval window).
  await page.click("#sign");
  await panel.waitForURL(/approval\.html\?panel=1/);
  await panel.waitForSelector("#approve");
  await panel.close();
  await expect(page.locator("#log")).toContainText('"code":4001', { timeout: 10_000 });
  context.off("page", count);
  expect(windows).toBe(0); // never a separate approval window while the panel was open
});

// Keep last: it stops the service worker.
test("approval window: a request lost to a service worker restart shows Request expired, not dead buttons", async () => {
  const page = context.pages().find((p) => p.url().startsWith(DAPP))!;
  const [approval] = await Promise.all([context.waitForEvent("page", (p) => p.url().includes("/approval.html")), page.click("#sign")]);
  await approval.waitForSelector("#approve");
  // What Chrome does to an idle extension service worker (the approval window's pings normally prevent it).
  const cdp = await context.newCDPSession(page);
  await cdp.send("ServiceWorker.enable");
  await cdp.send("ServiceWorker.stopAllWorkers");
  await expect(approval.locator("h1")).toHaveText("Request expired", { timeout: 15_000 });
  await expect(page.locator("#log")).toContainText('"code":4900');
  await Promise.all([approval.waitForEvent("close"), approval.click("#close-expired")]);
});
