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
  // Step 1 -> reveal, Continue; step 2 -> type the asked words.
  await popup.click("#reveal");
  await popup.click("#backup-next");

  for (const input of await popup.locator("[data-idx]").all()) {
    const idx = Number(await input.getAttribute("data-idx"));
    await input.fill(byIndex[idx]!);
  }
  await popup.click("#confirm");
  await expect(popup.locator("#address")).toHaveAttribute("data-address", /^0x[0-9a-fA-F]{40}$/);
  await popup.close();
});

test("dApp discovers the wallet via EIP-6963 and connects after approval", async () => {
  const page = await context.newPage();
  await page.goto(DAPP);
  await expect(page.locator("#wallets")).toContainText("ACF Wallet");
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
