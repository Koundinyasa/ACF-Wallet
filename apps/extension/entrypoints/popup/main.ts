import { BTC_BLOCK_MINUTES, BTC_FALLBACK_FEE_RATE, BTC_TARGET_BLOCKS, assertBtcAddress, isValidPhrase } from "@acf/core";
import type {
  AcfPriceChanges,
  BtcNetworkConfig,
  BtcSendQuote,
  BtcTx,
  Contact,
  FeeQuote,
  GasLevel,
  GasOptions,
  GasOverride,
  PriceWindow,
  SendRequest,
} from "@acf/core";
import type { Account, NetworkConfig, Token, TokenBalance, TxRecord, WalletState } from "@acf/core";
import { formatUnits, parseUnits } from "ethers";
import "../../lib/theme.css";
import { browser } from "wxt/browser";
import { api, onWalletEvent } from "../../lib/api-client";
import { DRAFT_KEY, DRAFT_TTL_MS } from "../../lib/draft";
import { biometricName, isPasskeyCancel, passkeySupported, setupPasskey, unlockWithPasskey } from "../../lib/passkey-client";
import { getSidePanelDefault, openInTab, openSidePanel, setSidePanelDefault, sidePanelApi, viewMode } from "../../lib/view-mode";
import { PANEL_APPROVAL_URL, linkPanel } from "../../lib/panel-link";
import { $, esc } from "../../lib/dom";
import {
  ACF_LOGO,
  avatar,
  bindSendValidation,
  btcIcon,
  copy,
  bindSensitiveCopy,
  enterTo,
  explorerName,
  formatAmount,
  formatUsd,
  highlightAddress,
  icon,
  networkIcon,
  onClick,
  qrSvg,
  sensitiveCopyBlock,
  shortAddress,
  siteIcon,
  timeAgo,
  toast,
  tokenIcon,
  tokenLogo,
  BTC_LOGO,
  nativeLogo,
  usdValue,
} from "../../lib/ui";

/** How often Home refreshes the ACF price (the core caches it for 20 s; changes per minute). */
const PRICE_REFRESH_MS = 20_000;

/** Selected change window on the price card; remembered per browser (a convenience only). */
let priceWindow: PriceWindow = (() => {
  try {
    const v = localStorage.getItem("acf.priceWindow");
    return v === "7d" || v === "1m" ? v : "24h";
  } catch {
    return "24h";
  }
})();

/**
 * Popup UI (plain TypeScript, no framework). Every action goes through the typed `api`
 * proxy to the service worker, exactly as a future React UI would.
 */
document.body.classList.add(viewMode);
const app = $("#app");

type Tab = "home" | "explore" | "sites" | "settings";
type View =
  | Tab
  | "send"
  | "receive"
  | "unlock-backup"
  | "accounts"
  | "add-wallet"
  | "import-wallet"
  | "import-key"
  | "restore"
  | "account-details"
  | "account-keys"
  | "account-phrase"
  | "address-book"
  | "contact-edit"
  | "token";

/** Context of the last render, for pages opened on top of a screen (transaction details). */
let lastCtx: Ctx | null = null;

/** Account shown on the Account details pages. */
let detailsAddress = "";

let view: View = "home";
let onboardTab: "create" | "import" = "create";
/** Set while the user is backing up their phrase (after create, or from the reminder card). */
let backup: { phrase: string[]; confirmIndexes: number[] } | null = null;
/** Send form, kept while moving between the form and review steps. */
let sendForm = { to: "", amount: "", token: "", max: false };
let sendStep: "form" | "review" | "done" = "form";
let sentHash = "";

interface Ctx {
  state: WalletState;
  accounts: Account[];
  networks: NetworkConfig[];
  /** EVM network (what dApps see; shown when btc is null) */
  network: NetworkConfig;
  account: Account;
  btcNetworks: BtcNetworkConfig[];
  /** Bitcoin network shown in the UI, or null when the EVM network is shown */
  btc: BtcNetworkConfig | null;
}

/** Name of the network the UI is showing (Bitcoin or EVM). */
const shownName = (ctx: Ctx) => ctx.btc?.name ?? ctx.network.name;

/** Bitcoin send flow state (kept while moving between form, review and done). */
let btcForm = { to: "", amount: "", max: false };
let btcStep: "form" | "review" | "done" = "form";
let btcTxid = "";

/** Each render bumps this; an older render that finishes late does not overwrite a newer one. */
let seq = 0;

async function render() {
  const my = ++seq;
  const state = await api.getState();
  if (my !== seq) return;
  closeSheet();
  walletUnlocked = state.initialized && state.unlocked;
  if (!walletUnlocked) void clearDraft();
  if (!state.initialized) return renderOnboarding();
  if (!state.unlocked) return view === "restore" ? renderRestore() : renderLocked(state);
  // A backup started at wallet creation continues after the popup was closed (like MetaMask).
  if (!backup && !state.backedUp) {
    const pending = await api.getPendingBackup().catch(() => null);
    if (my !== seq) return;
    if (pending) {
      backup = pending;
      backupStep = "words";
      backupRevealed = false;
    }
  }
  if (backup && !state.backedUp) return renderBackup();

  const [accounts, networks, btcNetworks] = await Promise.all([api.getAccounts(), api.getNetworks(), api.getBtcNetworks()]);
  if (my !== seq) return;
  const network = networks.find((n) => n.chainId === state.chainId) ?? networks[0]!;
  const account = accounts.find((a) => a.address === state.selectedAddress) ?? accounts[0]!;
  const btc = state.btcNetwork ? (btcNetworks.find((n) => n.id === state.btcNetwork) ?? null) : null;
  const ctx: Ctx = { state, accounts, networks, network, account, btcNetworks, btc };
  lastCtx = ctx;
  closeTxDetail();
  saveDraft();

  switch (view) {
    case "home":
      return renderHome(ctx);
    case "explore":
      return renderExplore(ctx);
    case "token":
      return renderTokenDetail(ctx);
    case "sites":
      return renderSites(ctx);
    case "settings":
      return renderSettings(ctx);
    case "send":
      return renderSend(ctx);
    case "receive":
      return renderReceive(ctx);
    case "unlock-backup":
      return renderBackupAuth();
    case "accounts":
      return renderAccounts(ctx);
    case "add-wallet":
      return renderAddWallet();
    case "import-wallet":
      return renderImportWallet();
    case "import-key":
      return renderImportKey();
    case "account-details":
      return renderAccountDetails(ctx);
    case "account-keys":
      return renderRevealSecret(ctx, "keys");
    case "account-phrase":
      return renderRevealSecret(ctx, "phrase");
    case "address-book":
      return renderAddressBook(ctx);
    case "contact-edit":
      return renderContactEdit(ctx);
  }
}

function go(next: View) {
  view = next;
  void render();
}

// ====================================================================== shared pieces

function bottomNav(active: Tab): string {
  const item = (tab: Tab, label: string, svg: string) =>
    `<button class="nav-btn ${active === tab ? "active" : ""}" id="nav-${tab}" data-nav="${tab}">${svg}<span>${label}</span></button>`;
  return `<nav class="bottom-nav">
    ${item("home", "Home", icon.home())}
    ${item("explore", "Explore", icon.compass())}
    ${item("sites", "dApps", icon.globe())}
    ${item("settings", "Settings", icon.settings())}
  </nav>`;
}

function bindNav() {
  document.querySelectorAll<HTMLElement>("[data-nav]").forEach((b) => b.addEventListener("click", () => go(b.dataset.nav as Tab)));
}

function titleBar(title: string, back?: View): string {
  return `<div class="titlebar">
    ${back ? `<button class="icon-btn" id="back" data-back="${back}" title="Back">${icon.back()}</button>` : `<span class="icon-btn placeholder" aria-hidden="true"></span>`}
    <h1>${esc(title)}</h1>
    <span class="icon-btn placeholder" aria-hidden="true"></span>
  </div>`;
}

function bindBack() {
  const b = document.querySelector<HTMLElement>("#back");
  b?.addEventListener("click", () => go(b.dataset.back as View));
}

function networkChip(name: string): string {
  return `<button class="chip" id="network-chip">${icon.filter()}<span>Network: ${esc(name)}</span></button>`;
}

function explorerTx(network: NetworkConfig, hash: string): string | null {
  return network.explorerUrl ? `${network.explorerUrl.replace(/\/$/, "")}/tx/${hash}` : null;
}

// ====================================================================== sheets

function closeSheet() {
  document.querySelector(".overlay")?.remove();
}

function openSheet(title: string, body: string, foot = ""): HTMLElement {
  closeSheet();
  const overlay = document.createElement("div");
  overlay.className = "overlay";
  overlay.innerHTML = `<div class="sheet" data-scope>
    <div class="sheet-head"><h2>${esc(title)}</h2><button class="icon-btn" data-close title="Close">${icon.close()}</button></div>
    <div class="scroll">${body}</div>
    ${foot ? `<div class="sheet-foot">${foot}<div class="error" data-error></div></div>` : ""}
  </div>`;
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay || (e.target as Element).closest("[data-close]")) closeSheet();
  });
  document.body.appendChild(overlay);
  return overlay;
}

// ====================================================================== accounts

/** Wallet groups the user collapsed on the Accounts screen (kept while the popup is open). */
const collapsed = new Set<string>();

function renderAccounts(ctx: Ctx) {
  const { accounts, account: selected } = ctx;
  const hdWallets = [...new Set(accounts.filter((a) => a.type === "hd").map((a) => a.wallet ?? 0))].sort((a, b) => a - b);
  const imported = accounts.filter((a) => a.type !== "hd");

  const row = (a: Account) => `<div class="list-item account-row ${a.address === selected.address ? "selected" : ""}" data-select="${a.address}" data-search="${esc(`${a.name} ${a.address}`.toLowerCase())}">
      ${avatar(a.address, 40, "square")}
      <span class="grow">
        <div class="primary ellipsis">${esc(a.name)}</div>
        <div class="row" style="gap:8px;margin-top:6px">
          <button class="mini-btn" data-details="${a.address}" title="Show details">${icon.chevronDown(16)}</button>
          <button class="mini-btn addr" data-copy-addr="${a.address}" title="Copy address">${shortAddress(a.address)} ${icon.copy(13)}</button>
        </div>
        <div class="account-details hidden" data-details-for="${a.address}"></div>
      </span>
      <button class="icon-btn kebab" data-options="${a.address}" title="Account options">${icon.more()}</button>
    </div>`;
  const group = (key: string, title: string | null, list: Account[], addWallet: number | null) => {
    const closed = collapsed.has(key);
    return `${
      title
        ? `<button class="group-head" data-group="${key}"><span>${esc(title)}</span>${closed ? icon.chevronDown() : icon.chevronUp()}</button>`
        : ""
    }
    <div class="${closed ? "hidden" : ""}" data-group-body="${key}">
      ${list.map(row).join("")}
      ${
        addWallet === null
          ? ""
          : `<button class="list-item add-row" data-add-account="${addWallet}"><span class="add-tile">${icon.plus(22)}</span><span>Add account</span></button>`
      }
    </div>`;
  };
  const multi = hdWallets.length > 1;

  app.innerHTML = `<div class="screen" data-scope>
    <div class="titlebar">
      <button class="icon-btn" id="back" data-back="home" title="Back">${icon.back()}</button>
      <h1>Accounts</h1>
      <button class="icon-btn" id="accounts-settings" title="Settings">${icon.settings(22)}</button>
    </div>
    <label class="search">${icon.search()}<input id="acc-search" placeholder="Search your accounts" autocomplete="off" spellcheck="false" /></label>
    <div class="scroll" id="account-list">
      ${hdWallets
        .map((w) => group(`w${w}`, multi ? `Wallet ${w + 1}` : null, accounts.filter((a) => a.type === "hd" && (a.wallet ?? 0) === w), w))
        .join("")}
      ${imported.length ? group("imported", "Imported accounts", imported, null) : ""}
      <div class="empty hidden" id="acc-none">No accounts match your search</div>
      <div class="pad"><div class="error" data-error></div></div>
    </div>
    <div class="footer"><button class="btn soft" id="add-wallet">Add wallet</button></div>
  </div>`;
  bindBack();
  $("#accounts-settings").addEventListener("click", () => go("settings"));
  $("#add-wallet").addEventListener("click", () => go("add-wallet"));

  // Selecting a row switches account; inner buttons stop the click from bubbling to the row.
  document.querySelectorAll<HTMLElement>("[data-select]").forEach((r) =>
    r.addEventListener("click", async (e) => {
      // composedPath is fixed at dispatch, so this still works when a button handler re-renders its own content.
      if (e.composedPath().some((el) => el instanceof HTMLButtonElement)) return;
      await api.selectAccount(r.dataset.select!);
      go("home");
    }),
  );
  document.querySelectorAll<HTMLElement>("[data-copy-addr]").forEach((b) =>
    b.addEventListener("click", () => copy(b.dataset.copyAddr!, "Address copied")),
  );
  document.querySelectorAll<HTMLElement>("[data-details]").forEach((b) =>
    b.addEventListener("click", () => toggleDetails(ctx, b)),
  );
  document.querySelectorAll<HTMLElement>("[data-options]").forEach((b) =>
    b.addEventListener("click", () => accountOptions(ctx, accounts.find((a) => a.address === b.dataset.options)!)),
  );
  document.querySelectorAll<HTMLElement>("[data-add-account]").forEach((b) =>
    onClick(b, async () => {
      const a = await api.addAccount(Number(b.dataset.addAccount));
      await api.selectAccount(a.address);
      toast(`${a.name} added`);
      await render();
    }),
  );
  document.querySelectorAll<HTMLElement>("[data-group]").forEach((b) =>
    b.addEventListener("click", () => {
      const key = b.dataset.group!;
      if (collapsed.has(key)) collapsed.delete(key);
      else collapsed.add(key);
      void render();
    }),
  );
  $<HTMLInputElement>("#acc-search").addEventListener("input", (e) => {
    const q = (e.target as HTMLInputElement).value.trim().toLowerCase();
    let shown = 0;
    document.querySelectorAll<HTMLElement>("[data-group-body]").forEach((g) => q && g.classList.remove("hidden"));
    document.querySelectorAll<HTMLElement>("[data-select]").forEach((r) => {
      const match = !q || r.dataset.search!.includes(q);
      r.classList.toggle("hidden", !match);
      if (match) shown++;
    });
    document.querySelectorAll<HTMLElement>("[data-add-account], [data-group]").forEach((el) => el.classList.toggle("hidden", !!q));
    $("#acc-none").classList.toggle("hidden", shown > 0);
    if (!q) void render(); // restore collapsed groups
  });
}

/** Expands a row to show the account's balance on the current network and where it comes from. */
async function toggleDetails(ctx: Ctx, btn: HTMLElement) {
  const address = btn.dataset.details!;
  const box = $(`[data-details-for="${address}"]`);
  const open = box.classList.toggle("hidden") === false;
  btn.innerHTML = open ? icon.chevronUp(16) : icon.chevronDown(16);
  if (!open || box.dataset.loaded) return;
  const a = ctx.accounts.find((x) => x.address === address)!;
  const source = a.type === "hd" ? `Recovery phrase${(a.wallet ?? 0) > 0 ? ` ${(a.wallet ?? 0) + 1}` : ""} · ${a.path}` : "Imported private key";
  box.innerHTML = `<div class="kv small" style="margin-top:10px">
      <div><span>Balance</span><span id="bal-${address}"><span class="spinner" style="display:inline-block;width:14px;height:14px"></span></span></div>
      <div><span>Source</span><span class="mono" style="font-size:11px">${esc(source)}</span></div>
      <div><span>Address</span><span class="mono" style="font-size:11px">${esc(address)}</span></div>
      ${a.btc?.btc ? `<div><span>Bitcoin</span><span class="mono" style="font-size:11px">${esc(a.btc.btc)}</span></div>` : ""}
    </div>`;
  box.dataset.loaded = "1";
  try {
    const native = (await api.getBalances(address)).find((b) => b.address === null);
    $(`#bal-${address}`).textContent = `${formatAmount(native?.formatted ?? "0", 6)} ${native?.symbol ?? ctx.network.nativeSymbol}`;
  } catch {
    $(`#bal-${address}`).textContent = "Unavailable";
  }
}

function accountOptions(ctx: Ctx, a: Account) {
  const explorer = ctx.network.explorerUrl?.replace(/\/$/, "");
  const opt = (id: string, svg: string, label: string, danger = false) =>
    `<button class="list-item" id="${id}" ${danger ? 'style="color:var(--bad)"' : ""}><span class="tx-icon" ${danger ? 'style="color:var(--bad)"' : ""}>${svg}</span><span class="primary">${label}</span></button>`;
  const sheet = openSheet(
    a.name,
    `${opt("opt-details", icon.file(), "Account details")}
     ${opt("opt-select", icon.check(), "Switch to this account")}
     ${opt("opt-rename", icon.pencil(), "Rename")}
     ${opt("opt-copy", icon.copy(20), "Copy address")}
     ${opt("opt-qr", icon.qr(), "Show QR code")}
     ${explorer ? opt("opt-explorer", icon.explorer(), `View on ${esc(explorerName(explorer))}`) : ""}
     ${a.type === "imported" ? opt("opt-remove", icon.trash(), "Remove account", true) : ""}
     <div class="pad" style="padding-bottom:16px"><div class="error" data-error></div></div>`,
  );
  sheet.querySelector("#opt-details")!.addEventListener("click", () => {
    detailsAddress = a.address;
    go("account-details");
  });
  sheet.querySelector("#opt-select")!.addEventListener("click", async () => {
    await api.selectAccount(a.address);
    go("home");
  });
  sheet.querySelector("#opt-rename")!.addEventListener("click", () => renameSheet(a));
  sheet.querySelector("#opt-copy")!.addEventListener("click", () => (closeSheet(), copy(a.address, "Address copied")));
  sheet.querySelector("#opt-qr")!.addEventListener("click", () => qrDialog(a.name, receiveEntries(ctx, a)[0]!));
  sheet.querySelector("#opt-explorer")?.addEventListener("click", () => window.open(`${explorer}/address/${a.address}`, "_blank"));
  onClick(sheet.querySelector("#opt-remove"), async () => {
    if (!confirm(`Remove ${a.name}? You can only get it back by importing its private key again.`)) return;
    await api.removeAccount(a.address);
    toast("Account removed");
    await render();
  });
}

// ====================================================================== account details

function detailsAccount(ctx: Ctx): Account | null {
  return ctx.accounts.find((a) => a.address === detailsAddress) ?? null;
}

function renderAccountDetails(ctx: Ctx) {
  const a = detailsAccount(ctx);
  if (!a) return go("accounts");
  const row = (id: string, label: string, value: string, clickable = true) =>
    `<${clickable ? "button" : "div"} class="detail-row" id="${id}">
       <span class="detail-label">${label}</span>
       <span class="detail-value ellipsis">${esc(value)}</span>
       ${clickable ? icon.chevronRight() : ""}
     </${clickable ? "button" : "div"}>`;
  const isHd = a.type === "hd";
  app.innerHTML = `<div class="screen">
    ${titleBar(a.name, "accounts")}
    <div class="scroll"><div class="pad stack" style="padding-top:16px;padding-bottom:16px">
      <div class="center" style="display:grid;justify-items:center;gap:10px;padding:6px 0 8px">
        ${avatar(a.address, 64, "square")}
        <button class="address-pill" id="details-address" title="Copy address">${shortAddress(a.address)} ${icon.copy()}</button>
      </div>
      <div class="detail-card">
        ${row("d-name", "Account name", a.name)}
        ${row("d-keys", "Private keys", "Unlock to reveal")}
      </div>
      <div class="detail-card">
        ${row("d-wallet", "Wallet", groupOf(a), false)}
        ${isHd ? row("d-phrase", "Secret Recovery Phrase", "Reveal") : ""}
      </div>
      ${a.type === "imported" ? `<p class="muted small" style="margin:0">This account was imported with a private key, so it isn't part of a recovery phrase. Keep a backup of its private key.</p>` : ""}
    </div></div>
  </div>`;
  bindBack();
  $("#details-address").addEventListener("click", () => copy(a.address, "Address copied"));
  $("#d-name").addEventListener("click", () => renameSheet(a));
  $("#d-keys").addEventListener("click", () => go("account-keys"));
  document.querySelector("#d-phrase")?.addEventListener("click", () => go("account-phrase"));
}

/**
 * "Name / Private keys" and "Name / Secret Recovery Phrase": password first, then the secret is
 * shown on this page only. Nothing revealed is kept: leaving the page (or any re-render) drops it.
 */
function renderRevealSecret(ctx: Ctx, what: "keys" | "phrase") {
  const a = detailsAccount(ctx);
  if (!a) return go("accounts");
  const title = what === "keys" ? "Private keys" : "Secret Recovery Phrase";
  const warning =
    what === "keys"
      ? `<div class="danger-card">${icon.warn(22)}<div><div class="danger-title">Don't share your private key</div>This key grants full control of your account for the associated chain. PIKS will never ask for it.</div></div>`
      : `<div class="danger-card">${icon.warn(22)}<div><div class="danger-title">Don't share your Secret Recovery Phrase</div>Anyone with it controls every account in ${esc(groupOf(a))}. PIKS will never ask for it.</div></div>`;
  app.innerHTML = `<div class="screen" data-scope>
    ${titleBar(`${a.name} / ${title}`, "account-details")}
    <div class="scroll"><div class="pad stack" style="padding-top:12px;padding-bottom:16px" id="secret-body">
      ${warning}
      <label class="field"><span style="color:var(--text);font-size:15px">Enter your password</span><input class="input" id="secret-pw" type="password" placeholder="Password" autocomplete="current-password" autofocus /></label>
      <div class="error" data-error></div>
      <div class="btn-row"><button class="btn secondary" id="secret-cancel">Cancel</button><button class="btn" id="secret-confirm">Confirm</button></div>
    </div></div>
  </div>`;
  bindBack();
  $("#secret-cancel").addEventListener("click", () => go("account-details"));
  enterTo(document.querySelector("#secret-pw"), document.querySelector("#secret-confirm"));
  onClick(document.querySelector("#secret-confirm"), async () => {
    const pw = $<HTMLInputElement>("#secret-pw").value;
    const body = $("#secret-body");
    if (what === "keys") {
      const keys = await api.exportPrivateKeys(a.address, pw);
      const entries: { id: string; label: string; sub: string; key: string }[] = [
        { id: "k-evm", label: "Ethereum & EVM networks", sub: ctx.networks.map((n) => n.name).join(", "), key: keys.evm },
        ...ctx.btcNetworks
          .filter((n) => keys.btc?.[n.id])
          .map((n) => ({ id: `k-${n.id}`, label: n.name, sub: "WIF format (Bitcoin wallets: import private key)", key: keys.btc![n.id]! })),
      ];
      body.innerHTML = `${warning}
        ${entries
          .map(
            (e) => `<div class="key-card">
              <div class="key-label">${esc(e.label)}</div>
              <div class="muted small">${esc(e.sub)}</div>
              <div class="key-box mono">${esc(e.key)}</div>
              ${sensitiveCopyBlock(e.id)}
            </div>`,
          )
          .join("")}
        <button class="btn secondary" id="secret-done">Done</button>`;
      for (const e of entries) bindSensitiveCopy(e.id, () => e.key);
    } else {
      const words = await api.revealPhrase(pw, a.wallet ?? 0);
      body.innerHTML = `${warning}
        <div class="words">${words.map((w, i) => `<span><i>${i + 1}</i>${esc(w)}</span>`).join("")}</div>
        ${sensitiveCopyBlock("phrase-copy")}
        <button class="btn secondary" id="secret-done">Done</button>`;
      bindSensitiveCopy("phrase-copy", () => words.join(" "));
    }
    $("#secret-done").addEventListener("click", () => go("account-details"));
  });
}

/**
 * Some passkey providers (e.g. Google Password Manager) can't show their prompt inside the side
 * panel; a full browser tab always works (MetaMask's "Trouble unlocking? → Open full screen").
 */
function passkeyTroubleDialog(title: string) {
  const d = openDialog(
    `<button class="icon-btn close" data-close title="Close">${icon.close()}</button>
     <p class="dialog-title">${esc(title)}</p>
     <p class="desc">Some passkey providers can't show the ${esc(biometricName)} prompt inside the side panel. Open the wallet in a browser tab and try again.</p>
     <p class="desc">You can always unlock with your password instead.</p>
     <div class="stack" style="margin-top:16px">
       <button class="btn" id="trouble-tab">Open in a browser tab</button>
     </div>`,
    title,
  );
  onClick(d.querySelector("#trouble-tab"), async () => {
    await openInTab();
    d.remove();
  });
}

/** Settings → "Unlock with Touch ID": password first (like MetaMask), then the passkey prompts. */
function passkeySetupSheet() {
  const sheet = openSheet(
    `Unlock with ${biometricName}`,
    `<div class="pad stack" style="padding-top:4px">
       <p class="muted" style="margin:0">Enter your password to set up ${biometricName}. You'll be asked to use ${biometricName} twice: once to create a passkey for PIKS, once to confirm it.</p>
       <input class="input" id="pk-pw" type="password" placeholder="Password" autocomplete="current-password" />
       <p class="muted small" style="margin:0">The passkey only works in this browser on this device. Your password and recovery phrase keep working.</p>
     </div>`,
    `<button class="btn" id="pk-continue">Continue</button>
     ${viewMode === "panel" ? `<button class="link-btn center" id="pk-trouble">Trouble verifying?</button>` : ""}`,
  );
  sheet.querySelector("#pk-trouble")?.addEventListener("click", () => passkeyTroubleDialog("Trouble verifying"));
  const input = sheet.querySelector<HTMLInputElement>("#pk-pw")!;
  input.focus();
  onClick(sheet.querySelector("#pk-continue"), async () => {
    try {
      await setupPasskey(input.value);
    } catch (e) {
      if (isPasskeyCancel(e)) throw new Error(`${biometricName} setup was cancelled.`);
      throw e;
    }
    closeSheet();
    toast(`${biometricName} unlock is on`);
    await render();
  });
  enterTo(input, sheet.querySelector("#pk-continue"));
}

function renameSheet(a: Account) {
  const sheet = openSheet(
    "Rename account",
    `<div class="pad stack" style="padding-top:4px">
       <div class="row">${avatar(a.address, 32, "square")}<span class="muted small">${shortAddress(a.address)}</span></div>
       <input class="input" id="rename-input" maxlength="32" value="${esc(a.name)}" autocomplete="off" />
     </div>`,
    `<button class="btn" id="rename-save">Save</button>`,
  );
  const input = sheet.querySelector<HTMLInputElement>("#rename-input")!;
  input.focus();
  input.select();
  onClick(sheet.querySelector("#rename-save"), async () => {
    await api.renameAccount(a.address, input.value);
    toast("Account renamed");
    await render();
  });
  enterTo(input, sheet.querySelector("#rename-save"));
}

function renderAddWallet() {
  const card = (id: string, svg: string, title: string, sub: string, soon = false) =>
    `<button class="option-card" id="${id}" ${soon ? "disabled" : ""}>
       <span class="option-icon">${svg}</span>
       <span class="grow"><div class="primary">${title}</div><div class="secondary">${sub}</div></span>
       ${soon ? `<span class="badge">Soon</span>` : ""}
     </button>`;
  app.innerHTML = `<div class="screen">
    ${titleBar("Add a wallet", "accounts")}
    <div class="scroll"><div class="pad stack" style="padding-top:16px">
      ${card("aw-phrase", icon.wallet(), "Import a wallet", "Using a 12, 18 or 24-word seed phrase")}
      ${card("aw-key", icon.download(), "Import an account", "Via a private key")}
      ${card("aw-hw", icon.hardware(), "Connect a hardware wallet", "Using USB or a QR code", true)}
    </div></div>
  </div>`;
  bindBack();
  $("#aw-phrase").addEventListener("click", () => go("import-wallet"));
  $("#aw-key").addEventListener("click", () => go("import-key"));
}

function renderImportWallet() {
  app.innerHTML = `<div class="screen" data-scope>
    ${titleBar("Import a wallet", "add-wallet")}
    <div class="scroll"><div class="pad stack" style="padding-top:16px">
      <p class="muted" style="margin:0">Enter a recovery phrase to add its accounts alongside your current wallet. Your password stays the same.</p>
      <label class="field"><span>Recovery phrase (12, 18 or 24 words)</span>
        <textarea class="input" id="iw-phrase" spellcheck="false" autocomplete="off" placeholder="Enter words separated by spaces" autofocus></textarea></label>
      <div class="notice">${icon.shield(18)}<span>Only enter a phrase on this screen. PIKS will never ask for it anywhere else.</span></div>
      <div class="error" data-error></div>
    </div></div>
    <div class="footer"><button class="btn" id="iw-import">Import wallet</button></div>
  </div>`;
  bindBack();
  onClick(document.querySelector("#iw-import"), async () => {
    const a = await api.addWallet($<HTMLTextAreaElement>("#iw-phrase").value);
    toast(`Wallet imported · ${a.name}`);
    go("home");
  });
}

function renderImportKey() {
  app.innerHTML = `<div class="screen" data-scope>
    ${titleBar("Import an account", "add-wallet")}
    <div class="scroll"><div class="pad stack" style="padding-top:16px">
      <p class="muted" style="margin:0">Imported accounts are not part of your recovery phrase. Keep a separate backup of the private key.</p>
      <label class="field"><span>Private key</span>
        <div class="row"><input class="input grow" id="pk" type="password" placeholder="64 hex characters" autocomplete="off" spellcheck="false" autofocus />
        <button class="icon-btn" id="pk-show" title="Show or hide">${icon.eye(20)}</button></div></label>
      <div class="error" data-error></div>
    </div></div>
    <div class="footer"><button class="btn" id="import-pk">Import account</button></div>
  </div>`;
  bindBack();
  $("#pk-show").addEventListener("click", () => {
    const i = $<HTMLInputElement>("#pk");
    i.type = i.type === "password" ? "text" : "password";
  });
  onClick(document.querySelector("#import-pk"), async () => {
    const a = await api.importPrivateKey($<HTMLInputElement>("#pk").value.trim());
    await api.selectAccount(a.address);
    toast("Account imported");
    go("home");
  });
  enterTo(document.querySelector("#pk"), document.querySelector("#import-pk"));
}

/** Test networks shown in the network picker (kept while the popup is open). */
let showTestNetworks: boolean | null = null;

/** Network picker, like MetaMask: logo and name only, the current one highlighted, test networks folded away. */
function networkSheet(ctx: Ctx) {
  const current = (key: string) => (ctx.btc ? key === `btc:${ctx.btc.id}` : key === `evm:${ctx.network.chainId}`);
  const row = (key: string, tile: string, name: string, attr: string) => `<button class="net-row${current(key) ? " selected" : ""}" ${attr}>
      ${tile}<span class="grow ellipsis">${esc(name)}</span>
    </button>`;
  const evm = (n: NetworkConfig) => row(`evm:${n.chainId}`, networkIcon(n, 34), n.name, `data-chain="${n.chainId}"`);
  const btc = (n: BtcNetworkConfig) => row(`btc:${n.id}`, btcIcon(n, 34), n.name, `data-btc="${n.id}"`);
  const onTestnet = ctx.btc ? !!ctx.btc.testnet : !!ctx.network.testnet;
  showTestNetworks ??= onTestnet;
  const main = ctx.networks.filter((n) => !n.testnet).map(evm).join("") + ctx.btcNetworks.filter((n) => !n.testnet).map(btc).join("");
  const test = ctx.networks.filter((n) => n.testnet).map(evm).join("") + ctx.btcNetworks.filter((n) => n.testnet).map(btc).join("");
  const sheet = openSheet(
    "Select network",
    `<div class="net-list">${main}
       <button class="net-toggle" id="net-test-toggle" aria-expanded="${showTestNetworks}">
         <span class="grow">Test networks</span>${showTestNetworks ? icon.chevronUp(18) : icon.chevronDown(18)}
       </button>
       <div id="net-test" ${showTestNetworks ? "" : "hidden"}>${test}</div>
     </div>
     <div class="pad" data-scope><div class="error" data-error></div></div>`,
  );
  sheet.querySelector(".sheet")!.classList.add("net-sheet");
  sheet.querySelector(".net-row.selected")?.scrollIntoView({ block: "nearest" });
  sheet.querySelector("#net-test-toggle")!.addEventListener("click", (e) => {
    showTestNetworks = !showTestNetworks;
    const b = e.currentTarget as HTMLElement;
    b.setAttribute("aria-expanded", String(showTestNetworks));
    b.querySelector("svg")!.outerHTML = showTestNetworks ? icon.chevronUp(18) : icon.chevronDown(18);
    sheet.querySelector<HTMLElement>("#net-test")!.hidden = !showTestNetworks;
    if (showTestNetworks) sheet.querySelector("#net-test")!.scrollIntoView({ block: "nearest", behavior: "smooth" });
  });
  sheet.querySelectorAll<HTMLElement>("[data-chain]").forEach((el) =>
    onClick(el, async () => {
      await api.switchNetwork(Number(el.dataset.chain));
      closeSheet();
      await render();
    }),
  );
  sheet.querySelectorAll<HTMLElement>("[data-btc]").forEach((el) =>
    onClick(el, async () => {
      await api.selectBtcNetwork(el.dataset.btc as BtcNetworkConfig["id"]);
      closeSheet();
      await render();
    }),
  );
}

// ====================================================================== onboarding

function renderOnboarding() {
  app.innerHTML = `<div class="screen">
    <div class="scroll">
      <div class="hero">
        <img class="logo" src="/brand/piks.png" alt="PIKS" />
        <h1>PIKS</h1>
        <p>A self-custodial wallet for Bitcoin, Ethereum and other EVM networks. Your keys never leave this device.</p>
      </div>
      <div class="pad stack" data-scope>
        <div class="segmented">
          <button id="tab-create" class="${onboardTab === "create" ? "active" : ""}">Create new</button>
          <button id="tab-import" class="${onboardTab === "import" ? "active" : ""}">Import</button>
        </div>
        ${
          onboardTab === "create"
            ? `<label class="field"><span>Password (min 8 characters)</span><input class="input" id="new-pw" type="password" autocomplete="new-password" autofocus /></label>
               <label class="field"><span>Confirm password</span><input class="input" id="new-pw2" type="password" autocomplete="new-password" /></label>
               <p class="muted small" style="margin:0">This password unlocks the wallet on this browser only. Your 18-word recovery phrase is the only way to restore it anywhere else.</p>
               <div class="error" data-error></div>
               <button class="btn" id="create">Create wallet</button>`
            : `<label class="field"><span>Recovery phrase (12–24 words)</span><textarea class="input" id="imp-phrase" spellcheck="false" autocomplete="off" placeholder="Enter words separated by spaces"></textarea></label>
               <label class="field"><span>New password (min 8 characters)</span><input class="input" id="imp-pw" type="password" autocomplete="new-password" /></label>
               <label class="field"><span>Confirm password</span><input class="input" id="imp-pw2" type="password" autocomplete="new-password" /></label>
               <div class="error" data-error></div>
               <button class="btn" id="import">Import wallet</button>`
        }
        <div style="height:16px"></div>
      </div>
    </div>
  </div>`;

  $("#tab-create").addEventListener("click", () => ((onboardTab = "create"), renderOnboarding()));
  $("#tab-import").addEventListener("click", () => ((onboardTab = "import"), renderOnboarding()));

  const samePw = (a: string, b: string) => {
    if ($<HTMLInputElement>(a).value !== $<HTMLInputElement>(b).value) throw new Error("Passwords do not match");
  };
  onClick(document.querySelector("#create"), async () => {
    samePw("#new-pw", "#new-pw2");
    backup = await api.createWallet($<HTMLInputElement>("#new-pw").value);
    backupStep = "words";
    backupRevealed = false;
    await render();
  });
  enterTo(document.querySelector("#new-pw2"), document.querySelector("#create"));
  onClick(document.querySelector("#import"), async () => {
    samePw("#imp-pw", "#imp-pw2");
    await api.importWallet($<HTMLTextAreaElement>("#imp-phrase").value, $<HTMLInputElement>("#imp-pw").value);
    view = "home";
    await render();
  });
  enterTo(document.querySelector("#imp-pw2"), document.querySelector("#import"));
}

/** Skip for now: Home shows the "Back up your wallet" card, which asks for the password. */
async function remindBackupLater() {
  await api.dismissPendingBackup().catch(() => {});
  backup = null;
  backupStep = "words";
  backupRevealed = false;
  go("home");
}

/** Backup is two steps (like MetaMask): show the phrase, then confirm a few of its words. */
let backupStep: "words" | "confirm" = "words";
let backupRevealed = false;

function renderBackup() {
  const b = backup!;
  if (backupStep === "confirm") return renderBackupConfirm(b);
  app.innerHTML = `<div class="screen" data-scope>
    ${titleBar("Back up your wallet")}
    <div class="scroll"><div class="pad backup-step">
      <div class="step-label">Step 1 of 2 · Save your recovery phrase</div>
      <p class="backup-intro">Write these ${b.phrase.length} words on paper, in order. Anyone with them can take your funds. PIKS will never ask for them.</p>
      <div class="reveal-wrap">
        <div class="words compact ${backupRevealed ? "" : "blur"}" id="words">${b.phrase.map((w, i) => `<span><i>${i + 1}</i>${esc(w)}</span>`).join("")}</div>
        <button class="reveal-cover ${backupRevealed ? "hidden" : ""}" id="reveal">
          ${icon.eye(28)}
          <span class="reveal-title">Tap to reveal your phrase</span>
          <span class="reveal-sub">Make sure no one is watching your screen</span>
        </button>
      </div>
      <div class="backup-tools ${backupRevealed ? "" : "hidden"}" id="backup-tools">
        ${sensitiveCopyBlock("copy-phrase", "Copy to clipboard", true)}
        <button class="link-btn" id="hide-words">${icon.eye(16)} Hide</button>
      </div>
    </div></div>
    <div class="footer stack">
      <button class="btn" id="backup-next" ${backupRevealed ? "" : "disabled"}>Continue</button>
      <button class="link-btn center" id="later">Remind me later</button>
    </div>
  </div>`;
  bindSensitiveCopy("copy-phrase", () => b.phrase.join(" "));
  const setRevealed = (on: boolean) => {
    $("#words").classList.toggle("blur", !on);
    $("#reveal").classList.toggle("hidden", on);
    $("#backup-tools").classList.toggle("hidden", !on);
    if (on) {
      backupRevealed = true;
      $<HTMLButtonElement>("#backup-next").disabled = false;
    }
  };
  $("#reveal").addEventListener("click", () => setRevealed(true));
  $("#hide-words").addEventListener("click", () => setRevealed(false));
  $("#backup-next").addEventListener("click", () => {
    backupStep = "confirm";
    renderBackup();
  });
  $("#later").addEventListener("click", () => void remindBackupLater());
}

/**
 * Step 2, like MetaMask: the phrase is shown in order with a few words missing, and the user taps
 * the missing words (shuffled) into the blanks. Tapping a filled blank puts its word back.
 */
function renderBackupConfirm(b: { phrase: string[]; confirmIndexes: number[] }) {
  const blanks = [...b.confirmIndexes].sort((x, y) => x - y);
  // Choices carry their own id, so a word that appears twice in the phrase still works.
  const choices = shuffle(blanks.map((index, id) => ({ id, word: b.phrase[index]! })));
  /** Blank index -> choice id placed there. */
  const filled = new Map<number, number>();
  const active = () => blanks.find((i) => !filled.has(i));

  app.innerHTML = `<div class="screen" data-scope>
    <div class="titlebar"><button class="icon-btn" id="backup-back" title="Back">${icon.back()}</button><h1>Confirm your phrase</h1><span class="icon-btn placeholder" aria-hidden="true"></span></div>
    <div class="scroll"><div class="pad stack" style="padding-top:16px;padding-bottom:16px">
      <div class="step-label">Step 2 of 2 · Confirm your recovery phrase</div>
      <p class="muted" style="margin:0">Select the missing words in the correct order.</p>
      <div class="words compact confirm-grid" id="confirm-grid"></div>
      <div class="word-choices" id="word-choices"></div>
    </div></div>
    <div class="footer stack">
      <div class="error center" data-error></div>
      <button class="btn" id="confirm" disabled>Confirm backup</button>
      <button class="link-btn center" id="later">Remind me later</button>
    </div>
  </div>`;

  const draw = (wrong: Set<number> = new Set()) => {
    const next = active();
    $("#confirm-grid").innerHTML = b.phrase
      .map((w, i) => {
        if (!blanks.includes(i)) return `<span><i>${i + 1}</i>${esc(w)}</span>`;
        const c = filled.has(i) ? choices.find((x) => x.id === filled.get(i)) : undefined;
        const cls = ["blank", c ? "filled" : "", i === next ? "active" : "", wrong.has(i) ? "invalid" : ""].filter(Boolean).join(" ");
        return `<button type="button" class="${cls}" data-blank="${i}" ${c ? `title="Remove ${esc(c.word)}"` : "tabindex=\"-1\""}><i>${i + 1}</i>${c ? esc(c.word) : "&nbsp;"}</button>`;
      })
      .join("");
    const used = new Set(filled.values());
    $("#word-choices").innerHTML = choices
      .map((c) => `<button type="button" class="word-choice" data-choice="${c.id}" ${used.has(c.id) ? "disabled" : ""}>${esc(c.word)}</button>`)
      .join("");
    $<HTMLButtonElement>("#confirm").disabled = filled.size < blanks.length;
    document.querySelectorAll<HTMLButtonElement>("[data-choice]").forEach((el) =>
      el.addEventListener("click", () => {
        const at = active();
        if (at === undefined) return;
        filled.set(at, Number(el.dataset.choice));
        $("[data-error]").textContent = "";
        draw();
      }),
    );
    document.querySelectorAll<HTMLButtonElement>("[data-blank].filled").forEach((el) =>
      el.addEventListener("click", () => {
        filled.delete(Number(el.dataset.blank));
        $("[data-error]").textContent = "";
        draw();
      }),
    );
  };
  draw();

  $("#backup-back").addEventListener("click", () => {
    backupStep = "words";
    renderBackup();
  });
  onClick(document.querySelector("#confirm"), async () => {
    const answers = blanks.map((index) => ({ index, word: choices.find((c) => c.id === filled.get(index))?.word ?? "" }));
    try {
      await api.confirmBackup(answers);
    } catch (err) {
      // Show which blanks are wrong so the user can tap them out and try again.
      draw(new Set(answers.filter((a) => a.word !== b.phrase[a.index]).map((a) => a.index)));
      throw new Error("Some words are in the wrong place. Tap them to remove, then try again.");
    }
    backup = null;
    backupStep = "words";
    backupRevealed = false;
    view = "home";
    toast("Backup confirmed");
    await render();
  });
  $("#later").addEventListener("click", () => void remindBackupLater());
}

/** Random order (crypto randomness, Fisher-Yates). */
function shuffle<T>(items: T[]): T[] {
  const out = [...items];
  const buf = new Uint32Array(1);
  for (let i = out.length - 1; i > 0; i--) {
    crypto.getRandomValues(buf);
    const j = buf[0]! % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Asks for the password before showing the phrase for a later backup. */
function renderBackupAuth() {
  app.innerHTML = `<div class="screen" data-scope>
    ${titleBar("Back up your wallet", "home")}
    <div class="scroll"><div class="pad stack" style="padding-top:16px">
      <p class="muted" style="margin:0">Enter your password to see your recovery phrase.</p>
      <label class="field"><span>Password</span><input class="input" id="bk-pw" type="password" autofocus /></label>
      <div class="error" data-error></div>
    </div></div>
    <div class="footer"><button class="btn" id="bk-continue">Continue</button></div>
  </div>`;
  bindBack();
  onClick(document.querySelector("#bk-continue"), async () => {
    const phrase = await api.revealPhrase($<HTMLInputElement>("#bk-pw").value);
    const idx = [...phrase.keys()].sort(() => Math.random() - 0.5).slice(0, 4).sort((a, b) => a - b);
    backup = { phrase, confirmIndexes: idx };
    backupStep = "words";
    backupRevealed = false;
    view = "home";
    await render();
  });
  enterTo(document.querySelector("#bk-pw"), document.querySelector("#bk-continue"));
}

/** Prompt for Touch ID automatically only once per page, and never right after the user locked here. */
let passkeyAutoPrompted = false;

function renderLocked(state: WalletState) {
  const passkey = state.passkeyUnlock;
  app.innerHTML = `<div class="screen" data-scope>
    <div class="scroll">
      <div class="hero" style="padding-top:${passkey ? 48 : 64}px">
        <img class="logo" src="/brand/piks.png" alt="PIKS" />
        <h1>Welcome back</h1>
        <p>${passkey ? `Unlock with ${biometricName} or your password.` : "Enter your password to unlock your wallet."}</p>
      </div>
      <div class="pad stack">
        ${
          passkey
            ? `<button class="btn" id="unlock-passkey">${icon.fingerprint(20)} Unlock with ${biometricName}</button>
               <div class="or-sep"><span>or use your password</span></div>`
            : ""
        }
        <label class="field"><span>Password</span><input class="input" id="pw" type="password" ${passkey ? "" : "autofocus"} /></label>
        <div class="error" data-error></div>
        <button class="btn ${passkey ? "secondary" : ""}" id="unlock">Unlock</button>
        <button class="link-btn center" id="forgot">Forgot password?</button>
        ${passkey && viewMode === "panel" ? `<button class="link-btn center" id="passkey-trouble">Trouble unlocking?</button>` : ""}
      </div>
    </div>
  </div>`;
  onClick(document.querySelector("#unlock"), async () => {
    await api.unlock($<HTMLInputElement>("#pw").value);
    view = "home";
    await render();
  });
  enterTo(document.querySelector("#pw"), document.querySelector("#unlock"));
  $("#forgot").addEventListener("click", forgotPasswordDialog);

  if (!passkey) return;
  const tryPasskey = async () => {
    const btn = $<HTMLButtonElement>("#unlock-passkey");
    const err = $("[data-error]");
    btn.disabled = true;
    err.textContent = "";
    try {
      await unlockWithPasskey();
      view = "home";
      await render();
    } catch (e) {
      // Cancelled / timed out: stay quiet, the password field is right there.
      if (!isPasskeyCancel(e) && btn.isConnected) err.textContent = (e as Error).message;
    } finally {
      if (btn.isConnected) btn.disabled = false;
    }
  };
  $("#unlock-passkey").addEventListener("click", () => void tryPasskey());
  document.querySelector("#passkey-trouble")?.addEventListener("click", () => passkeyTroubleDialog("Trouble unlocking"));
  if (!passkeyAutoPrompted) {
    passkeyAutoPrompted = true;
    void tryPasskey();
  }
}

// ====================================================================== forgot password

/** Centered dialog (same look as the QR card). Returns the overlay; closes on ✕ or backdrop click. */
function openDialog(inner: string, label: string): HTMLElement {
  closeSheet();
  const overlay = document.createElement("div");
  overlay.className = "overlay center";
  overlay.innerHTML = `<div class="dialog dialog-left" role="dialog" aria-modal="true" aria-label="${esc(label)}" data-scope>${inner}</div>`;
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay || (e.target as Element).closest("[data-close]")) overlay.remove();
  });
  document.body.appendChild(overlay);
  return overlay;
}

function forgotPasswordDialog() {
  const d = openDialog(
    `<button class="icon-btn close" data-close title="Close">${icon.close()}</button>
     <p class="dialog-title">Forgot your password?</p>
     <p class="desc">We can't recover your password for you. It never leaves this device, so there is nothing to reset on a server.</p>
     <p class="desc">Add your wallet back to PIKS by entering the recovery phrase associated with it.</p>
     <div class="stack" style="margin-top:20px">
       <button class="btn" id="fp-import">Import wallet</button>
       <button class="btn soft" id="fp-no-phrase">I don't know my phrase</button>
     </div>`,
    "Forgot your password",
  );
  d.querySelector("#fp-import")!.addEventListener("click", () => {
    d.remove();
    restoreStep = "phrase";
    restorePhrase = "";
    go("restore");
  });
  d.querySelector("#fp-no-phrase")!.addEventListener("click", () => noPhraseDialog());
}

function noPhraseDialog() {
  const d = openDialog(
    `<div class="dialog-head">
       <button class="icon-btn" id="np-back" title="Back">${icon.back()}</button>
       <span class="warn-icon">${icon.warn(30)}</span>
       <button class="icon-btn" data-close title="Close">${icon.close()}</button>
     </div>
     <p class="dialog-title center" style="margin:8px 0 16px">Don't have your recovery phrase?</p>
     <p class="desc">We can't recover your recovery phrase. You can reset the wallet to create a new one, and import your accounts using private keys if you have them.</p>
     <p class="desc">Resetting will <b>permanently</b> delete all wallet data in PIKS on this device. <b>Your funds stay on the blockchain</b>, but you'll need the recovery phrase or private keys to access them again.</p>
     <div class="error" data-error></div>
     <button class="btn danger-solid" id="np-reset" style="margin-top:8px">Yes, reset wallet</button>`,
    "Don't have your recovery phrase",
  );
  d.querySelector("#np-back")!.addEventListener("click", forgotPasswordDialog);
  onClick(d.querySelector("#np-reset"), async () => {
    await api.resetWallet();
    d.remove();
    view = "home";
    toast("Wallet reset");
    await render();
  });
}

let restoreStep: "phrase" | "password" = "phrase";
/** Held only while this popup is open, between the two restore steps. */
let restorePhrase = "";

const phraseWords = (text: string) => text.trim().toLowerCase().split(/\s+/).filter(Boolean);

function renderRestore() {
  if (restoreStep === "password") return renderRestorePassword();
  app.innerHTML = `<div class="screen" data-scope>
    <div class="titlebar"><button class="icon-btn" id="rs-back" title="Back">${icon.back()}</button><span class="spacer"></span></div>
    <div class="scroll"><div class="pad stack" style="padding-top:8px">
      <h1 class="page-title">Import a wallet</h1>
      <p class="muted" style="margin:0">Enter your recovery phrase. By importing the wallet, you will <b style="color:var(--text)">erase your current wallet data</b> from this device. This can't be undone.</p>
      <textarea class="input phrase-box" id="rs-phrase" spellcheck="false" autocomplete="off" autocapitalize="off"
        placeholder="Add a space between each word and make sure no one is watching.">${esc(restorePhrase)}</textarea>
      <div class="row small"><span class="muted" id="rs-count"></span><span class="spacer"></span><button class="link-btn paste-btn" id="rs-paste">Paste</button></div>
      <div class="error" data-error></div>
    </div></div>
    <div class="footer"><button class="btn" id="rs-continue" disabled>Continue</button></div>
  </div>`;
  const box = $<HTMLTextAreaElement>("#rs-phrase");
  const update = () => {
    const n = phraseWords(box.value).length;
    $("#rs-count").textContent = n ? `${n} word${n === 1 ? "" : "s"}` : "";
    $<HTMLButtonElement>("#rs-continue").disabled = ![12, 15, 18, 21, 24].includes(n);
    $("[data-error]").textContent = "";
  };
  box.addEventListener("input", update);
  update();
  box.focus();
  $("#rs-back").addEventListener("click", () => {
    restorePhrase = "";
    go("home"); // locked -> unlock screen
  });
  $("#rs-paste").addEventListener("click", async () => {
    try {
      box.value = (await navigator.clipboard.readText()).trim();
      update();
    } catch {
      box.focus();
      toast("Press ⌘V or Ctrl+V to paste");
    }
  });
  onClick(document.querySelector("#rs-continue"), async () => {
    const phrase = phraseWords(box.value).join(" ");
    if (!isValidPhrase(phrase)) throw new Error("That isn't a valid recovery phrase. Check the words and their order.");
    restorePhrase = phrase;
    restoreStep = "password";
    await render();
  });
}

function renderRestorePassword() {
  app.innerHTML = `<div class="screen" data-scope>
    <div class="titlebar"><button class="icon-btn" id="rs-back" title="Back">${icon.back()}</button><span class="spacer"></span></div>
    <div class="scroll"><div class="pad stack" style="padding-top:8px">
      <h1 class="page-title">Create a new password</h1>
      <p class="muted" style="margin:0">This password unlocks PIKS on this device only.</p>
      <label class="field"><span>New password (min 8 characters)</span><input class="input" id="rs-pw" type="password" autocomplete="new-password" autofocus /></label>
      <label class="field"><span>Confirm password</span><input class="input" id="rs-pw2" type="password" autocomplete="new-password" /></label>
      <div class="notice bad">${icon.warn()}<span>The wallet currently on this device will be erased and replaced.</span></div>
      <div class="error" data-error></div>
    </div></div>
    <div class="footer"><button class="btn" id="rs-restore">Restore wallet</button></div>
  </div>`;
  $("#rs-back").addEventListener("click", () => {
    restoreStep = "phrase";
    void render();
  });
  onClick(document.querySelector("#rs-restore"), async () => {
    const pw = $<HTMLInputElement>("#rs-pw").value;
    if (pw !== $<HTMLInputElement>("#rs-pw2").value) throw new Error("Passwords do not match");
    await api.restoreWallet(restorePhrase, pw);
    restorePhrase = "";
    restoreStep = "phrase";
    view = "home";
    toast("Wallet restored");
    await render();
  });
  enterTo(document.querySelector("#rs-pw2"), document.querySelector("#rs-restore"));
}

// ====================================================================== home

function renderHome(ctx: Ctx) {
  const { account, network, state, btc } = ctx;
  const btcAddress = btc ? (account.btc?.[btc.id] ?? null) : null;
  /** Address shown in the header pill: the Bitcoin one while Bitcoin is shown. */
  const shownAddress = btc ? (btcAddress ?? account.address) : account.address;
  app.innerHTML = `<div class="screen">
    <div class="topbar">
      <div class="grow">
        <button class="account-btn" id="account-btn"><span class="ellipsis">${esc(account.name)}</span>${icon.chevronDown()}</button>
        <div><button class="address-pill" id="address" data-address="${account.address}" title="Copy address">${btc ? btcIcon(btc, 20) : avatar(account.address, 20)}<span>${shortAddress(shownAddress)}</span>${icon.copy()}</button></div>
      </div>
      ${viewMode === "popup" && sidePanelApi() ? `<button class="icon-btn" id="open-panel" title="Open in side panel (stays open while you browse)">${icon.sidePanel()}</button>` : ""}
      <button class="icon-btn" id="lock" title="Lock wallet">${icon.lock()}</button>
      <button class="icon-btn" id="menu" title="${state.backedUp ? "Settings" : "Settings · back up your recovery phrase"}">${icon.menu()}${state.backedUp ? "" : `<span class="dot attention" aria-label="Recovery phrase not backed up"></span>`}</button>
    </div>
    <div class="scroll">
      <div class="balance">
        <div class="amount" id="total"><span class="spinner" style="display:inline-block"></span></div>
        <div class="sub">${esc(shownName(ctx))}${(btc ?? network).testnet ? " · Test network" : ""}</div>
      </div>
      <div class="actions">
        <button class="action" id="act-send">${icon.send()}<span>Send</span></button>
        <button class="action" id="act-receive">${icon.receive()}<span>Receive</span></button>
        <button class="action soon" id="act-swap" aria-disabled="true" title="Swap is coming soon">${icon.swap()}<span>Swap</span><em class="soon-pill">Soon</em></button>
      </div>
      ${
        state.backedUp
          ? ""
          : `<div class="pad" style="margin-bottom:16px"><div class="card warn">
              <span class="grow"><div class="title">Back up your wallet</div><div class="muted small">Save your recovery phrase so you never lose access.</div></span>
              <button class="btn small" id="backup-now">Back up</button>
            </div></div>`
      }
      <div class="pad" style="margin-bottom:16px">
        <div class="card price-card" id="acf-price-card">
          <img class="acf-tile acf-logo" src="${ACF_LOGO}" alt="ACF" />
          <div class="pc-left">
            <div class="price-label">ACF</div>
            <div class="price-value" id="acf-price"><span class="spinner" style="display:inline-block;width:16px;height:16px"></span></div>
          </div>
          <div class="pc-right">
            <div class="range-tabs" role="tablist" aria-label="Price change period">
              ${(["24h", "7d", "1m"] as const)
                .map((w) => `<button class="range-tab ${w === priceWindow ? "active" : ""}" data-range="${w}" role="tab">${w.toUpperCase()}</button>`)
                .join("")}
            </div>
            <div class="price-change" id="acf-change"></div>
          </div>
        </div>
      </div>
      <div class="tabs" role="tablist">
        <button class="tab ${homeTab === "tokens" ? "active" : ""}" data-home-tab="tokens" role="tab">Tokens</button>
        <button class="tab ${homeTab === "activity" ? "active" : ""}" data-home-tab="activity" role="tab">Activity</button>
      </div>
      <div class="toolbar">${networkChip(shownName(ctx))}<span class="spacer"></span>${ctx.btc || homeTab === "activity" ? "" : `<button class="icon-btn" id="import-toggle" title="Import token">${icon.plus()}</button>`}</div>
      <div class="pad stack hidden" id="import-form" data-scope style="padding-top:8px;padding-bottom:8px">
        <div class="row"><input class="input grow" id="token-addr" placeholder="Token contract address 0x…" spellcheck="false" /><button class="btn small" id="import-token">Import</button></div>
        <div class="error" data-error></div>
      </div>
      <div id="balances" class="${homeTab === "activity" ? "hidden" : ""}"></div>
      <div id="home-activity" class="${homeTab === "activity" ? "" : "hidden"}"><div class="empty"><span class="spinner"></span></div></div>
    </div>
    ${bottomNav("home")}
  </div>`;

  bindNav();
  $("#account-btn").addEventListener("click", () => go("accounts"));
  $("#network-chip").addEventListener("click", () => networkSheet(ctx));
  $("#address").addEventListener("click", () => copy(shownAddress, `${shownName(ctx)} address copied`));
  onClick(document.querySelector("#lock"), async () => {
    passkeyAutoPrompted = true;
    await api.lock();
    await render();
  });
  $("#menu").addEventListener("click", () => go("settings"));
  onClick(document.querySelector("#open-panel"), async () => {
    await openSidePanel();
    window.close(); // the panel takes over; the popup would close on the next click anyway
  });
  $("#act-send").addEventListener("click", () => {
    sendStep = "form";
    btcStep = "form";
    gasChoice = { level: "market" };
    go("send");
  });
  $("#act-receive").addEventListener("click", () => go("receive"));
  $("#act-swap").addEventListener("click", () => toast("Swap is coming soon"));
  document.querySelector("#backup-now")?.addEventListener("click", () => go("unlock-backup"));
  document.querySelector("#import-toggle")?.addEventListener("click", () => {
    $("#import-form").classList.toggle("hidden");
    $<HTMLInputElement>("#token-addr").focus();
  });
  onClick(document.querySelector("#import-token"), async () => {
    const t = await api.importToken($<HTMLInputElement>("#token-addr").value.trim());
    toast(`${t.symbol} imported`);
    await render();
  });
  enterTo(document.querySelector("#token-addr"), document.querySelector("#import-token"));

  const homeSeq = seq;
  let changes: AcfPriceChanges | null = null;
  const showChange = () => {
    const el = $("#acf-change");
    const c = changes?.windows[priceWindow];
    if (!c) {
      el.innerHTML = changes === null ? "" : `<span class="muted small" title="Change unavailable">—</span>`;
      el.title = "";
      return;
    }
    const dir = c.changePct.startsWith("-") ? "down" : /[1-9]/.test(c.changePct) ? "up" : "flat";
    const arrow = dir === "down" ? "▼ " : dir === "up" ? "▲ " : "";
    // The selected 24H / 7D / 1M button says which period; only "since launch" needs words.
    el.innerHTML = `<span class="chg ${dir}">${arrow}${esc(c.changePct.replace("-", ""))}%</span>${c.sinceLaunch ? ` <span class="muted small">since launch</span>` : ""}`;
    el.title = `${c.sinceLaunch ? "Pool launched" : "Then"} ${new Date(c.blockTime * 1000).toLocaleString()}: ${c.then} AUSD (block ${c.block})`;
  };
  document.querySelectorAll<HTMLElement>("[data-range]").forEach((b) =>
    b.addEventListener("click", () => {
      priceWindow = b.dataset.range as PriceWindow;
      try {
        localStorage.setItem("acf.priceWindow", priceWindow);
      } catch {
        /* storage unavailable: keep it for this session only */
      }
      document.querySelectorAll("[data-range]").forEach((x) => x.classList.toggle("active", x === b));
      showChange();
    }),
  );
  const loadPrice = async () => {
    try {
      const p = await api.getAcfPrice();
      if (homeSeq !== seq) return;
      // Cents like the token rows ($1.00); 4 decimals only below $1 so small prices don't read $0.00.
      $("#acf-price").textContent = priceLabel(p.price);
      $("#acf-price").title = `1 ACF = ${p.price} ${p.quote} · updated ${new Date(p.updatedAt).toLocaleTimeString()}`;
    } catch {
      if (homeSeq !== seq) return;
      $("#acf-price").innerHTML = `<span class="muted">Price unavailable</span>`;
    }
  };
  const loadChanges = async () => {
    try {
      changes = await api.getAcfPriceChanges();
    } catch {
      // History needs an archive RPC; if it is down the live price still shows.
      changes = changes ?? ({ windows: {} } as unknown as AcfPriceChanges);
    }
    if (homeSeq === seq) showChange();
  };
  void loadPrice();
  void loadChanges();
  // Poll while Home is on screen; any re-render bumps `seq` and stops it.
  const timer = window.setInterval(() => {
    if (homeSeq !== seq) return window.clearInterval(timer);
    void loadPrice();
    void loadChanges();
  }, PRICE_REFRESH_MS);

  document.querySelectorAll<HTMLElement>("[data-home-tab]").forEach((b) =>
    b.addEventListener("click", () => {
      if (b.dataset.homeTab === homeTab) return;
      homeTab = b.dataset.homeTab as "tokens" | "activity";
      void render();
    }),
  );
  if (homeTab === "activity") void loadHomeActivity(btc, btcAddress, network, account.address);

  if (btc) {
    void loadBtcHome(btc, btcAddress);
    return;
  }

  void (async () => {
    const my = seq;
    let balances: TokenBalance[];
    let prices: Record<string, string> = {};
    try {
      [balances, prices] = await Promise.all([
        api.getBalances(account.address),
        api.getPrices().catch(() => ({}) as Record<string, string>),
      ]);
    } catch (err) {
      if (my !== seq) return;
      $("#total").innerHTML = `<span class="muted" style="font-size:20px">Unavailable</span>`;
      $("#balances").innerHTML = `<div class="empty"><div class="error">Could not load balances</div><div class="small">${esc((err as Error).message)}</div></div>`;
      return;
    }
    if (my !== seq) return;
    const native = balances.find((b) => b.address === null);
    const priceOf = (b: TokenBalance) => (b.address ? prices[b.address.toLowerCase()] : prices.native);
    // With a native-coin price (mainnets), the headline is the USD total of everything priced, like MetaMask.
    if (prices.native) {
      const total = balances.reduce((sum, b) => {
        const p = priceOf(b);
        return p ? sum + parseUnits(usdValue(b.raw, b.decimals, p), 18) : sum;
      }, 0n);
      $("#total").innerHTML = esc(formatUsd(formatUnits(total, 18)));
    } else {
      $("#total").innerHTML = native
        ? `${esc(formatAmount(native.formatted, 4))}<span class="sym">${esc(native.symbol)}</span>`
        : `0<span class="sym">${esc(network.nativeSymbol)}</span>`;
    }
    $("#balances").innerHTML = balances
      .map((b) => {
        const price = priceOf(b);
        const amount = `${formatAmount(b.formatted, 6)} ${b.symbol}`;
        return `<div class="list-item clickable" data-token="${esc(b.address ?? "")}" role="button" tabindex="0" title="${esc(b.symbol)} details">
          ${tokenIcon(b.symbol, network.name, tokenLogo(network.chainId, b.address, b.logo), nativeLogo(network.chainId))}
          <span class="grow"><div class="primary ellipsis">${esc(b.symbol)}</div><div class="secondary ellipsis">${esc(price ? priceLabel(price) : b.name)}</div></span>
          ${
            price
              ? `<span class="end"><div class="primary">${esc(formatUsd(usdValue(b.raw, b.decimals, price)))}</div><div class="secondary">${esc(amount)}</div></span>`
              : `<span class="end"><div class="primary">${esc(formatAmount(b.formatted, 6))}</div><div class="secondary">${esc(b.symbol)}</div></span>`
          }
        </div>`;
      })
      .join("");
    bindTokenRows();
  })();
}

/** Home tab: "tokens" (balances) or "activity" (every transaction on this network, like MetaMask). */
let homeTab: "tokens" | "activity" = "tokens";

/** Home → Activity: all transactions on the shown network, grouped by date. */
async function loadHomeActivity(btc: BtcNetworkConfig | null | undefined, btcAddress: string | null, network: NetworkConfig, address: string) {
  const my = seq;
  const box = () => document.querySelector<HTMLElement>("#home-activity");
  const none = `<div class="empty"><div>No activity yet</div><div class="small muted">Transactions on this network will show here.</div></div>`;
  try {
    if (btc) {
      const items = btcAddress ? await api.getBtcActivity(undefined, btc.id) : [];
      if (my === seq && box()) box()!.innerHTML = items.length ? items.slice(0, 100).map((t) => btcActivityRow(t, btc)).join("") : none;
      return;
    }
    const draw = (items: TxRecord[]) => {
      if (my === seq && box()) box()!.innerHTML = items.length ? activityList(items.slice(0, 100), network) : none;
    };
    draw(await api.getActivity(address));
    // Pick up confirmations of pending sends, then redraw if anything changed.
    if ((await api.refreshPendingTransactions().catch(() => 0)) > 0) draw(await api.getActivity(address));
  } catch (err) {
    if (my === seq && box()) box()!.innerHTML = `<div class="empty error">${esc((err as Error).message)}</div>`;
  }
}

/** Home token rows open the token detail screen. */
function bindTokenRows() {
  document.querySelectorAll<HTMLElement>("#balances [data-token]").forEach((row) => {
    const open = () => {
      detailToken = row.dataset.token ?? "";
      txFilter = "all";
      go("token");
    };
    row.addEventListener("click", open);
    row.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), open()));
  });
}

/** Unit price for a list row: cents for coins worth $1 or more, 4 decimals below that (e.g. POL). */
const priceLabel = (price: string) => formatUsd(price, Number(price) >= 1 ? 2 : 4);

/** Home balance + single BTC row for the shown Bitcoin network. */
async function loadBtcHome(n: BtcNetworkConfig, address: string | null) {
  const my = seq;
  if (!address) {
    $("#total").innerHTML = `<span class="muted" style="font-size:20px">No Bitcoin address</span>`;
    $("#balances").innerHTML = `<div class="empty small">This account was imported with a private key, so it has no Bitcoin address.<br />Switch to an account from your recovery phrase.</div>`;
    for (const id of ["#act-send", "#act-receive"]) $<HTMLButtonElement>(id).disabled = true;
    return;
  }
  try {
    // Testnet coins have no value, so only mainnet BTC gets a price.
    const [b, price] = await Promise.all([
      api.getBtcBalance(undefined, n.id),
      n.testnet ? Promise.resolve(undefined) : api.getCoinPrices().then((p) => p.BTC?.price).catch(() => undefined),
    ]);
    if (my !== seq) return;
    const usd = price ? formatUsd(usdValue(b.total, n.decimals, price)) : null;
    const amount = `${formatAmount(b.formatted, 8)} ${b.symbol}`;
    $("#total").innerHTML = usd ? esc(usd) : `${esc(formatAmount(b.formatted, 8))}<span class="sym">${esc(b.symbol)}</span>`;
    const pending = BigInt(b.unconfirmed);
    const pendingText = pending !== 0n ? `${pending > 0n ? "+" : ""}${formatAmount(formatUnits(pending, 8), 8)} pending` : "";
    $("#balances").innerHTML = `<div class="list-item clickable" data-token="" role="button" tabindex="0" title="${esc(b.symbol)} details">
        ${tokenIcon(b.symbol, n.name, BTC_LOGO, BTC_LOGO)}
        <span class="grow"><div class="primary">${esc(b.symbol)}</div><div class="secondary">${esc(pendingText || (price ? priceLabel(price) : n.name))}</div></span>
        <span class="end"><div class="primary">${esc(usd ?? formatAmount(b.formatted, 8))}</div><div class="secondary">${esc(usd ? amount : b.symbol)}</div></span>
      </div>`;
    bindTokenRows();
  } catch (err) {
    if (my !== seq) return;
    $("#total").innerHTML = `<span class="muted" style="font-size:20px">Unavailable</span>`;
    $("#balances").innerHTML = `<div class="empty"><div class="error">Could not load the Bitcoin balance</div><div class="small">${esc((err as Error).message)}</div></div>`;
  }
}

// ====================================================================== send (bitcoin)


async function renderSendBtc(ctx: Ctx) {
  const n = ctx.btc!;
  const { account } = ctx;
  const from = account.btc?.[n.id];
  if (!from) return go("home");
  // Like MetaMask: no fee choice. Target the next block; 5 sat/vB if the rate can't be fetched.
  let feeRate = BTC_FALLBACK_FEE_RATE;
  const req = () => ({ to: btcForm.to, amount: btcForm.amount, max: btcForm.max, feeRate, network: n.id });

  if (btcStep === "done") {
    const url = `${n.explorerUrl}/tx/${btcTxid}`;
    app.innerHTML = `<div class="screen">
      <div class="scroll"><div class="hero" style="padding-top:72px">
        <div class="tx-icon" style="width:64px;height:64px;background:#143a24;color:var(--ok)">${icon.check(32)}</div>
        <h1>Bitcoin sent</h1>
        <p>It confirms once a miner includes it in a block (usually 10–60 minutes, depending on the fee).</p>
        <p class="mono" style="margin-top:6px">${shortAddress(btcTxid)}</p>
        <a href="${esc(url)}" target="_blank" rel="noopener">View on mempool.space</a>
      </div></div>
      <div class="footer btn-row"><button class="btn secondary" id="done-home">Done</button><button class="btn" id="done-activity">View activity</button></div>
    </div>`;
    const reset = () => ((btcForm = { to: "", amount: "", max: false }), (btcStep = "form"));
    $("#done-home").addEventListener("click", () => (reset(), go("home")));
    $("#done-activity").addEventListener("click", () => {
      reset();
      detailToken = "";
      txFilter = "all";
      go("token");
    });
    return;
  }

  feeRate = await api
    .getBtcFees(n.id)
    .then((f) => f.fast)
    .catch(() => BTC_FALLBACK_FEE_RATE);

  if (btcStep === "review") {
    app.innerHTML = `<div class="screen" data-scope>
      ${titleBar("Review", "send")}
      <div class="scroll"><div class="pad stack" style="padding-top:16px">
        <div class="center" style="padding:8px 0 4px">
          <div class="muted small">You're sending</div>
          <div style="font-size:30px;font-weight:700"><span id="btc-amount">${esc(formatAmount(btcForm.amount, 8))}</span> ${esc(n.symbol)}</div>
          ${btcForm.max ? `<div class="muted small">Max · sends your whole balance minus the network fee</div>` : ""}
        </div>
        <div class="kv">
          <div><span>From</span><span class="row" style="justify-content:flex-end">${btcIcon(n, 18)}${esc(account.name)}</span></div>
          <div><span>To</span><span class="mono">${esc(btcForm.to)}</span></div>
          <div><span>Network</span><span>${esc(n.name)}</span></div>
          <div><span>Estimated time</span><span>~${BTC_TARGET_BLOCKS * BTC_BLOCK_MINUTES} min</span></div>
          <div><span>Network fee</span><span id="fee"><span class="spinner" style="display:inline-block"></span></span></div>
          <div><span>Fee rate</span><span id="fee-rate">—</span></div>
          <div><span>Total</span><span id="total-btc">—</span></div>
        </div>
        ${n.testnet ? "" : `<div class="notice">${icon.warn()}<span>Bitcoin payments can't be reversed. Check the address carefully.</span></div>`}
        <div class="error" data-error></div>
      </div></div>
      <div class="footer btn-row"><button class="btn secondary" id="edit">Back</button><button class="btn" id="confirm-send" disabled>Confirm</button></div>
    </div>`;
    const back = () => ((btcStep = "form"), go("send"));
    $("#back").addEventListener("click", back);
    $("#edit").addEventListener("click", back);
    let quote: BtcSendQuote;
    try {
      quote = await api.estimateBtcSend(req());
    } catch (err) {
      $("#fee").textContent = "—";
      $("[data-error]").textContent = (err as Error).message;
      return;
    }
    $("#fee").textContent = `${BigInt(quote.feeSats).toLocaleString()} sats (${formatAmount(quote.feeFormatted, 8)} ${n.symbol})`;
    $("#fee-rate").textContent = `${quote.feeRate} sat/vB`;
    $("#total-btc").textContent = `${formatAmount(quote.totalFormatted, 8)} ${n.symbol}`;
    $("#btc-amount").textContent = formatAmount(quote.amountFormatted, 8);
    $<HTMLButtonElement>("#confirm-send").disabled = false;
    onClick(document.querySelector("#confirm-send"), async () => {
      const { txid } = await api.sendBtc(req());
      btcTxid = txid;
      btcStep = "done";
      await render();
    });
    return;
  }

  const balance = await api.getBtcBalance(undefined, n.id).catch(() => null);
  app.innerHTML = `<div class="screen" data-scope>
    ${titleBar(`Send ${n.symbol}`, "home")}
    <div class="scroll"><div class="pad stack" style="padding-top:16px">
      <div class="field"><span>From</span>
        <div class="origin-card">${btcIcon(n, 32)}<span class="grow"><div style="font-weight:600">${esc(account.name)}</div><div class="muted small">${shortAddress(from)}</div></span></div>
      </div>
      ${toField(n.testnet ? "tb1…" : "bc1… or other Bitcoin address", btcForm.to)}
      <label class="field"><span>Amount (${esc(n.symbol)})</span><input class="input amount-input" id="amount" placeholder="0" inputmode="decimal" autocomplete="off" value="${esc(btcForm.amount)}" /></label>
      <div class="amount-meta"><span class="field-error" id="amount-error"></span><span class="spacer"></span><span class="muted">${balance ? `${esc(formatAmount(balance.formatted, 8))} ${esc(n.symbol)} available` : ""}</span><button class="link-btn max-btn" id="btc-max">Max</button></div>
      <div class="error" data-error></div>
    </div></div>
    <div class="footer btn-row"><button class="btn secondary" id="cancel">Cancel</button><button class="btn" id="review">Review</button></div>
  </div>`;
  bindBack();
  // A fixed field makes the previous error stale.
  for (const id of ["#to", "#amount"]) $(id).addEventListener("input", () => ($("[data-error]").textContent = ""));
  const btcAmount = $<HTMLInputElement>("#amount");
  $("#btc-max").classList.toggle("active", btcForm.max);
  btcAmount.addEventListener("input", () => {
    btcForm.max = false;
    $("#btc-max").classList.remove("active");
  });
  const validate = bindSendValidation({
    to: $<HTMLInputElement>("#to"),
    toError: $("#to-error"),
    isValidAddress: (a) => {
      try {
        assertBtcAddress(a, n);
        return true;
      } catch {
        return false;
      }
    },
    amount: btcAmount,
    amountError: $("#amount-error"),
    button: $<HTMLButtonElement>("#review"),
    buttonLabel: "Review",
    balance: () => (balance ? { raw: BigInt(balance.total), decimals: n.decimals } : null),
    isMax: () => btcForm.max,
  });
  const syncBtcDraft = () => {
    btcForm = { to: $<HTMLInputElement>("#to").value.trim(), amount: btcAmount.value.trim(), max: btcForm.max };
    saveDraft();
  };
  for (const id of ["#to", "#amount"]) $(id).addEventListener("input", syncBtcDraft);
  void bindToField(ctx);
  onClick(document.querySelector("#btc-max"), async () => {
    const m = await api.getBtcMaxSend({ feeRate, network: n.id });
    btcAmount.value = m.amount;
    btcForm.max = true;
    $("#btc-max").classList.add("active");
    validate();
    syncBtcDraft();
  });
  $("#cancel").addEventListener("click", () => ((btcForm = { to: "", amount: "", max: false }), go("home")));
  onClick(document.querySelector("#review"), async () => {
    const to = $<HTMLInputElement>("#to").value.trim();
    const amount = $<HTMLInputElement>("#amount").value.trim();
    if (!to) throw new Error("Enter a Bitcoin address");
    if (!btcForm.max && (!/^\d+(\.\d+)?$/.test(amount) || !/[1-9]/.test(amount))) throw new Error("Enter an amount greater than zero");
    btcForm = { ...btcForm, to, amount };
    // Validate address, amount and funds now, so the review screen only shows sendable payments.
    await api.estimateBtcSend(req());
    btcStep = "review";
    await render();
  });
}

// ====================================================================== address book

/** Contact being created or edited (kept while picking a network). */
type ContactDraft = { id?: string; name: string; addresses: { network: string; address: string; label: string }[] };
let contactDraft: ContactDraft = { name: "", addresses: [{ network: "", address: "", label: "" }] };
/** Where the contact editor goes back to: the address book, or the send form it was opened from. */
let contactReturn: View = "address-book";

/** Address-book network key of what the UI shows: "eip155:<chainId>" or a Bitcoin network id. */
const addressNetworkOf = (ctx: Ctx) => (ctx.btc ? ctx.btc.id : `eip155:${ctx.network.chainId}`);

function addressNetwork(ctx: Ctx, key: string): { name: string; tile: (size: number) => string; testnet: boolean } | null {
  const b = ctx.btcNetworks.find((n) => n.id === key);
  if (b) return { name: b.name, tile: (s) => btcIcon(b, s), testnet: !!b.testnet };
  const m = /^eip155:(\d+)$/.exec(key);
  const e = m ? ctx.networks.find((n) => n.chainId === Number(m[1])) : undefined;
  return e ? { name: e.name, tile: (s) => networkIcon(e, s), testnet: !!e.testnet } : null;
}

/** Address of an account on a network (EVM address, or its Bitcoin address). */
const accountAddressOn = (a: Account, key: string) => (key.startsWith("eip155:") ? a.address : (a.btc?.[key as BtcNetworkConfig["id"]] ?? null));

const sameAddr = (a: string, b: string) => (/^(0x|bc1|tb1)/i.test(a) ? a.toLowerCase() === b.toLowerCase() : a === b);

/** Name we know for an address on this network: a contact or one of the user's accounts. */
function knownName(ctx: Ctx, contacts: Contact[], key: string, address: string): { name: string; kind: "contact" | "account"; label?: string } | null {
  for (const c of contacts) {
    const hit = c.addresses.find((x) => x.network === key && sameAddr(x.address, address));
    if (hit) return { name: c.name, kind: "contact", label: hit.label };
  }
  const acc = ctx.accounts.find((a) => {
    const own = accountAddressOn(a, key);
    return own ? sameAddr(own, address) : false;
  });
  return acc ? { name: acc.name, kind: "account" } : null;
}

function toField(placeholder: string, value: string): string {
  return `<div class="field">
      <div class="field-head"><span>To</span><button type="button" class="icon-btn book-btn" id="to-book" title="Address book">${icon.book(20)}</button></div>
      <input class="input" id="to" placeholder="${esc(placeholder)}" spellcheck="false" autocomplete="off" value="${esc(value)}" />
      <div class="to-hint" id="to-hint"></div>
    </div>
    <div class="field-error" id="to-error"></div>`;
}

/** Address book button + "Saved as …" hint under the To field (both send forms). */
async function bindToField(ctx: Ctx) {
  const input = $<HTMLInputElement>("#to");
  const key = addressNetworkOf(ctx);
  let contacts: Contact[] = [];
  const hint = () => {
    const el = document.querySelector<HTMLElement>("#to-hint");
    if (!el) return;
    const v = input.value.trim();
    const known = v ? knownName(ctx, contacts, key, v) : null;
    el.innerHTML = known
      ? `${icon.check(14)}<span>${known.kind === "contact" ? "Saved as" : "Your account"} <b>${esc(known.name)}</b>${known.label ? ` · ${esc(known.label)}` : ""}</span>`
      : "";
  };
  input.addEventListener("input", hint);
  $("#to-book").addEventListener("click", () =>
    addressPicker(ctx, (address) => {
      input.value = address;
      input.dispatchEvent(new Event("input", { bubbles: true })); // runs validation, hint and the draft
      document.querySelector<HTMLInputElement>("#amount")?.focus();
    }),
  );
  contacts = await api.getContacts().catch(() => []);
  hint();
}

/** SafePal-style picker: Recent · My wallets · Address book, for the network being sent on. */
function addressPicker(ctx: Ctx, onPick: (address: string) => void) {
  const key = addressNetworkOf(ctx);
  const net = addressNetwork(ctx, key)!;
  type PickTab = "recent" | "mine" | "book";
  const tabs: [PickTab, string][] = [
    ["recent", "Recent"],
    ["mine", "My wallets"],
    ["book", "Address book"],
  ];
  const sheet = openSheet(
    "Address book",
    `<div class="tabs picker-tabs">${tabs.map(([t, label]) => `<button class="tab" data-tab="${t}">${label}</button>`).join("")}</div>
     <div id="picker-list"></div>`,
  );
  sheet.querySelector(".sheet")!.classList.add("tall");
  const list = sheet.querySelector<HTMLElement>("#picker-list")!;
  const tile = (address: string) => (key.startsWith("eip155:") ? avatar(address, 36) : net.tile(36));
  const row = (title: string, address: string, tags: string[], contactId?: string) => `<div class="list-item pick-row" role="button" tabindex="0" data-pick="${esc(address)}">
      ${tile(address)}
      <span class="grow"><div class="primary ellipsis">${esc(title)}</div><div class="secondary pick-addr">${esc(address)}</div>
      <div class="row tag-row">${tags.map((t) => `<span class="badge">${esc(t)}</span>`).join("")}</div></span>
      ${
        contactId
          ? `<span class="pick-actions">
          <button class="icon-btn" data-edit="${esc(contactId)}" title="Edit contact" aria-label="Edit contact">${icon.pencil(18)}</button>
          <button class="icon-btn danger-icon" data-del="${esc(contactId)}" data-del-address="${esc(address)}" title="Delete" aria-label="Delete">${icon.trash(18)}</button>
        </span>`
          : ""
      }
    </div>`;
  const empty = (text: string, action = "") => `<div class="empty">${icon.search(36)}<div>${esc(text)}</div>${action}</div>`;
  const addLink = `<button class="link-btn" id="pick-add" style="margin-top:12px">Add contact</button>`;

  let contacts: Promise<Contact[]> | null = null;
  const loadContacts = () => (contacts ??= api.getContacts().catch(() => []));
  let current: PickTab = "recent";

  const show = async (t: PickTab) => {
    current = t;
    sheet.querySelectorAll<HTMLElement>("[data-tab]").forEach((b) => b.classList.toggle("active", b.dataset.tab === t));
    list.innerHTML = `<div class="center pad"><span class="spinner" style="display:inline-block"></span></div>`;
    let html = "";
    if (t === "recent") {
      const [recents, cs] = await Promise.all([api.getRecentRecipients(key).catch(() => []), loadContacts()]);
      html = recents.length
        ? recents
            .map((r) => {
              const known = knownName(ctx, cs, key, r.address);
              return row(known?.name ?? shortAddress(r.address), r.address, [timeAgo(r.timestamp), net.name]);
            })
            .join("")
        : empty(`No recent addresses on ${net.name}.`);
    } else if (t === "mine") {
      const mine = ctx.accounts
        .map((a) => ({ a, address: accountAddressOn(a, key) }))
        .filter((x): x is { a: Account; address: string } => !!x.address);
      html = mine.length
        ? mine.map(({ a, address }) => row(a.name, address, [...(a.address === ctx.account.address ? ["This account"] : []), net.name])).join("")
        : empty(`None of your accounts has a ${net.name} address.`);
    } else {
      const cs = await loadContacts();
      const entries = cs.flatMap((c) => c.addresses.filter((x) => x.network === key).map((x) => ({ c, x })));
      html = entries.length
        ? entries.map(({ c, x }) => row(c.name, x.address, [...(x.label ? [x.label] : []), net.name], c.id)).join("") +
          `<div class="center pad">${addLink}</div>`
        : empty(`You don't have any contacts on ${net.name} yet.`, addLink);
    }
    if (current !== t) return; // a newer tab was picked while loading
    list.innerHTML = html;
    list.querySelector("#pick-add")?.addEventListener("click", () => {
      contactDraft = { name: "", addresses: [{ network: key, address: "", label: "" }] };
      contactReturn = "send";
      closeSheet();
      go("contact-edit");
    });
  };
  list.addEventListener("click", (e) => {
    const target = e.target as Element;
    const edit = target.closest<HTMLElement>("[data-edit]");
    if (edit) {
      void loadContacts().then((cs) => {
        const c = cs.find((x) => x.id === edit.dataset.edit);
        if (!c) return;
        contactDraft = { id: c.id, name: c.name, addresses: c.addresses.map((x) => ({ ...x })) };
        contactReturn = "send";
        closeSheet();
        go("contact-edit");
      });
      return;
    }
    const del = target.closest<HTMLButtonElement>("[data-del]");
    if (del) {
      // First tap asks, second tap deletes (same as the contact editor).
      if (!del.classList.contains("armed")) {
        list.querySelectorAll(".armed").forEach((b) => {
          b.classList.remove("armed");
          b.innerHTML = icon.trash(18);
        });
        del.classList.add("armed");
        del.textContent = "Delete?";
        return;
      }
      del.disabled = true;
      void (async () => {
        try {
          const c = (await loadContacts()).find((x) => x.id === del.dataset.del);
          if (!c) return;
          const gone = del.dataset.delAddress!.toLowerCase();
          const rest = c.addresses.filter((x) => !(x.network === key && x.address.toLowerCase() === gone));
          // Only this address: delete the contact. Otherwise keep the contact's other addresses.
          if (rest.length) await api.saveContact({ id: c.id, name: c.name, addresses: rest });
          else await api.deleteContact(c.id);
          toast(rest.length ? "Address removed" : "Contact deleted");
          contacts = null;
          await show("book");
        } catch (err) {
          del.disabled = false;
          toast(err instanceof Error ? err.message : String(err));
        }
      })();
      return;
    }
    const pick = target.closest<HTMLElement>("[data-pick]");
    if (!pick) return;
    closeSheet();
    onPick(pick.dataset.pick!);
  });
  list.addEventListener("keydown", (e) => {
    const pick = e.target as HTMLElement;
    if ((e.key === "Enter" || e.key === " ") && pick.matches("[data-pick]")) {
      e.preventDefault();
      pick.click();
    }
  });
  sheet.querySelectorAll<HTMLElement>("[data-tab]").forEach((b) => b.addEventListener("click", () => void show(b.dataset.tab as PickTab)));
  void show("recent");
}

/** Settings → Address book. */
async function renderAddressBook(ctx: Ctx) {
  app.innerHTML = `<div class="screen">
    ${titleBar("Address book", "settings")}
    <div class="scroll" id="contacts"><div class="center pad"><span class="spinner" style="display:inline-block"></span></div></div>
    <div class="footer"><button class="btn" id="add-contact">${icon.plus(18)} Add contact</button></div>
  </div>`;
  bindBack();
  $("#add-contact").addEventListener("click", () => {
    contactDraft = { name: "", addresses: [{ network: "", address: "", label: "" }] };
    contactReturn = "address-book";
    go("contact-edit");
  });
  const contacts = await api.getContacts();
  const box = document.querySelector<HTMLElement>("#contacts");
  if (!box) return;
  box.innerHTML = contacts.length
    ? contacts
        .map((c) => {
          const nets = [...new Set(c.addresses.map((x) => addressNetwork(ctx, x.network)?.name ?? x.network))];
          return `<button class="list-item" data-contact="${esc(c.id)}">
            <span class="contact-initial">${esc(c.name.slice(0, 1).toUpperCase())}</span>
            <span class="grow"><div class="primary ellipsis">${esc(c.name)}</div>
              <div class="secondary ellipsis">${c.addresses.length === 1 ? shortAddress(c.addresses[0]!.address) : `${c.addresses.length} addresses`} · ${esc(nets.join(", "))}</div></span>
            ${icon.chevronRight()}
          </button>`;
        })
        .join("")
    : `<div class="empty">${icon.book(40)}<div>You don't have any contacts yet</div><div class="small" style="margin-top:4px">Save addresses you send to often, with a name you'll recognize.</div></div>`;
  box.querySelectorAll<HTMLElement>("[data-contact]").forEach((el) =>
    el.addEventListener("click", () => {
      const c = contacts.find((x) => x.id === el.dataset.contact)!;
      contactDraft = { id: c.id, name: c.name, addresses: c.addresses.map((x) => ({ ...x })) };
      contactReturn = "address-book";
      go("contact-edit");
    }),
  );
}

/** Add or edit a contact: name, then one or more (network, address, label). */
function renderContactEdit(ctx: Ctx) {
  const d = contactDraft;
  const max = 10;
  const addrBlock = (a: ContactDraft["addresses"][number], i: number) => {
    const net = a.network ? addressNetwork(ctx, a.network) : null;
    return `<div class="contact-addr" data-row="${i}">
      ${d.addresses.length > 1 ? `<div class="row"><span class="muted small grow">Address ${i + 1}</span><button class="link-btn danger-link" data-remove="${i}">Remove</button></div>` : ""}
      <button type="button" class="input select-like" data-net="${i}">
        ${net ? `${net.tile(24)}<span class="grow">${esc(net.name)}</span>` : `<span class="grow muted">Network</span>`}${icon.chevronRight()}
      </button>
      <textarea class="input" data-addr="${i}" rows="2" placeholder="Address" spellcheck="false" autocomplete="off" autocapitalize="off">${esc(a.address)}</textarea>
      <input class="input" data-label="${i}" maxlength="32" placeholder="Label (optional)" autocomplete="off" value="${esc(a.label)}" />
    </div>`;
  };
  app.innerHTML = `<div class="screen" data-scope>
    <div class="titlebar">
      <button class="icon-btn" id="back" title="Back">${icon.back()}</button>
      <h1>${d.id ? "Edit contact" : "New contact"}</h1>
      <button class="icon-btn" id="save-check" title="Save">${icon.check(22)}</button>
    </div>
    <div class="scroll"><div class="pad stack" style="padding-top:16px">
      <input class="input" id="c-name" maxlength="32" placeholder="Name" autocomplete="off" value="${esc(d.name)}" />
      ${d.addresses.map(addrBlock).join("")}
      ${d.addresses.length < max ? `<button class="btn secondary" id="c-more">Add more address</button>` : ""}
      ${d.id ? `<button class="btn danger" id="c-delete">Delete contact</button>` : ""}
    </div></div>
    <div class="footer stack" style="gap:8px"><div class="error" data-error></div><button class="btn" id="c-save">Save</button></div>
  </div>`;

  /** Keeps what was typed before re-rendering (network picker, add / remove address). */
  const sync = () => {
    d.name = $<HTMLInputElement>("#c-name").value;
    d.addresses.forEach((a, i) => {
      a.address = document.querySelector<HTMLTextAreaElement>(`[data-addr="${i}"]`)?.value.trim() ?? a.address;
      a.label = document.querySelector<HTMLInputElement>(`[data-label="${i}"]`)?.value ?? a.label;
    });
  };
  const leave = () => go(contactReturn);
  $("#back").addEventListener("click", leave);
  document.querySelectorAll<HTMLElement>("[data-net]").forEach((b) =>
    b.addEventListener("click", () => {
      sync();
      const i = Number(b.dataset.net);
      contactNetworkSheet(ctx, d.addresses[i]!.network, (key) => {
        d.addresses[i]!.network = key;
        renderContactEdit(ctx);
      });
    }),
  );
  document.querySelectorAll<HTMLElement>("[data-remove]").forEach((b) =>
    b.addEventListener("click", () => {
      sync();
      d.addresses.splice(Number(b.dataset.remove), 1);
      renderContactEdit(ctx);
    }),
  );
  document.querySelector("#c-more")?.addEventListener("click", () => {
    sync();
    d.addresses.push({ network: d.addresses.at(-1)?.network ?? "", address: "", label: "" });
    renderContactEdit(ctx);
  });
  const save = async () => {
    sync();
    if (!d.name.trim()) throw new Error("Enter a name");
    const missing = d.addresses.findIndex((a) => !a.network);
    if (missing >= 0) throw new Error(d.addresses.length > 1 ? `Choose a network for address ${missing + 1}` : "Choose a network");
    if (d.addresses.some((a) => !a.address)) throw new Error("Enter an address");
    const saved = await api.saveContact(d);
    toast(d.id ? "Contact updated" : "Contact saved");
    // Opened from Send → "Add contact": put the new address in an empty To field.
    if (contactReturn === "send") {
      const here = saved.addresses.find((x) => x.network === addressNetworkOf(ctx))?.address;
      if (here && ctx.btc && !btcForm.to) btcForm.to = here;
      if (here && !ctx.btc && !sendForm.to) sendForm.to = here;
    }
    leave();
  };
  onClick(document.querySelector("#c-save"), save);
  onClick(document.querySelector("#save-check"), save);
  const del = document.querySelector<HTMLButtonElement>("#c-delete");
  if (del) {
    let armed = false;
    onClick(del, async () => {
      if (!armed) {
        armed = true;
        del.textContent = "Tap again to delete";
        return;
      }
      await api.deleteContact(d.id!);
      toast("Contact deleted");
      leave();
    });
  }
  if (!d.id && !d.name) $<HTMLInputElement>("#c-name").focus();
}

/** Network list with search (the contact editor's "Network" field). */
function contactNetworkSheet(ctx: Ctx, current: string, onPick: (key: string) => void) {
  type Item = { key: string; name: string; tile: string; testnet: boolean };
  const items: Item[] = [
    ...ctx.btcNetworks.map((n) => ({ key: n.id, name: n.name, tile: btcIcon(n, 32), testnet: !!n.testnet })),
    ...ctx.networks.map((n) => ({ key: `eip155:${n.chainId}`, name: n.name, tile: networkIcon(n, 32), testnet: !!n.testnet })),
  ];
  const row = (n: Item) => `<button class="list-item ${n.key === current ? "selected" : ""}" data-key="${esc(n.key)}" data-search="${esc(n.name.toLowerCase())}">
      ${n.tile}<span class="grow"><div class="primary ellipsis">${esc(n.name)}</div></span>
      ${n.key === current ? `<span class="ok">${icon.check()}</span>` : ""}
    </button>`;
  const sheet = openSheet(
    "Networks",
    `<div class="pad" style="padding-bottom:4px"><label class="search">${icon.search()}<input id="cn-search" placeholder="Search" autocomplete="off" spellcheck="false" /></label></div>
     <div class="list-label" data-group>Networks</div>${items.filter((n) => !n.testnet).map(row).join("")}
     <div class="list-label" data-group>Test networks</div>${items.filter((n) => n.testnet).map(row).join("")}`,
  );
  sheet.querySelector(".sheet")!.classList.add("tall");
  const search = sheet.querySelector<HTMLInputElement>("#cn-search")!;
  search.addEventListener("input", () => {
    const q = search.value.trim().toLowerCase();
    sheet.querySelectorAll<HTMLElement>("[data-search]").forEach((el) => el.classList.toggle("hidden", !!q && !el.dataset.search!.includes(q)));
    sheet.querySelectorAll<HTMLElement>("[data-group]").forEach((el) => el.classList.toggle("hidden", !!q));
  });
  search.focus();
  sheet.querySelectorAll<HTMLElement>("[data-key]").forEach((el) =>
    el.addEventListener("click", () => {
      closeSheet();
      onPick(el.dataset.key!);
    }),
  );
}

// ====================================================================== send

async function renderSend(ctx: Ctx) {
  if (ctx.btc) return renderSendBtc(ctx);
  const { account, network } = ctx;
  if (sendStep === "done") return renderSendDone(ctx);

  if (sendStep === "review") return renderSendReview(ctx);

  const [tokens, balances] = await Promise.all([
    api.getTokens().catch(() => [] as Token[]),
    api.getBalances(account.address).catch(() => [] as TokenBalance[]),
  ]);
  const balanceOf = (token: string) => balances.find((b) => (b.address ?? "") === token);
  const assetOptions = [
    { value: "", label: network.nativeSymbol },
    ...tokens.map((t) => ({ value: t.address, label: t.symbol })),
  ];
  app.innerHTML = `<div class="screen" data-scope>
    ${titleBar("Send", "home")}
    <div class="scroll"><div class="pad stack" style="padding-top:16px">
      <div class="field"><span>From</span>
        <div class="origin-card">${avatar(account.address, 32)}<span class="grow"><div style="font-weight:600">${esc(account.name)}</div><div class="muted small">${shortAddress(account.address)}</div></span></div>
      </div>
      ${toField("Recipient address 0x…", sendForm.to)}
      <label class="field"><span>Asset</span><select class="input" id="asset">${assetOptions
        .map((o) => `<option value="${esc(o.value)}" ${o.value === sendForm.token ? "selected" : ""}>${esc(o.label)}</option>`)
        .join("")}</select></label>
      <label class="field"><span>Amount</span><input class="input amount-input" id="amount" placeholder="0" inputmode="decimal" autocomplete="off" value="${esc(sendForm.amount)}" /></label>
      <div class="amount-meta"><span class="field-error" id="amount-error"></span><span class="spacer"></span><span class="muted" id="avail"></span><button class="link-btn max-btn" id="max">Max</button></div>
      <div class="error" data-error></div>
    </div></div>
    <div class="footer btn-row">
      <button class="btn secondary" id="cancel">Cancel</button>
      <button class="btn" id="review">Review</button>
    </div>
  </div>`;
  bindBack();

  let maxMode = sendForm.max;
  const amountInput = $<HTMLInputElement>("#amount");
  const setMax = (on: boolean) => {
    maxMode = on;
    $("#max").classList.toggle("active", on);
  };
  setMax(maxMode);
  const updateAvail = () => {
    const b = balanceOf($<HTMLSelectElement>("#asset").value);
    $("#avail").textContent = b ? `${formatAmount(b.formatted, 6)} ${b.symbol} available` : "";
  };
  updateAvail();
  const validate = bindSendValidation({
    to: $<HTMLInputElement>("#to"),
    toError: $("#to-error"),
    isValidAddress: (a) => /^0x[0-9a-fA-F]{40}$/.test(a),
    amount: amountInput,
    amountError: $("#amount-error"),
    button: $<HTMLButtonElement>("#review"),
    buttonLabel: "Review",
    balance: () => {
      const b = balanceOf($<HTMLSelectElement>("#asset").value);
      return b ? { raw: BigInt(b.raw), decimals: b.decimals } : null;
    },
    isMax: () => maxMode,
  });
  $("#asset").addEventListener("change", () => {
    updateAvail();
    if (maxMode) {
      setMax(false);
      amountInput.value = "";
    }
    validate();
  });
  // Typing an amount turns Max off; Max fills in what can actually be sent.
  amountInput.addEventListener("input", () => setMax(false));
  // Keep the draft current while typing, so a closed popup reopens with these values.
  const syncDraft = () => {
    sendForm = { to: $<HTMLInputElement>("#to").value.trim(), amount: amountInput.value.trim(), token: $<HTMLSelectElement>("#asset").value, max: maxMode };
    saveDraft();
  };
  for (const id of ["#to", "#amount"]) $(id).addEventListener("input", syncDraft);
  void bindToField(ctx);
  $("#asset").addEventListener("change", syncDraft);
  onClick(document.querySelector("#max"), async () => {
    const token = $<HTMLSelectElement>("#asset").value || undefined;
    const m = await api.getMaxSendAmount({ token });
    amountInput.value = m.amount;
    setMax(true);
    validate();
    syncDraft();
  });
  $("#cancel").addEventListener("click", () => {
    sendForm = { to: "", amount: "", token: "", max: false };
    go("home");
  });
  onClick(document.querySelector("#review"), async () => {
    const to = $<HTMLInputElement>("#to").value.trim();
    const amount = $<HTMLInputElement>("#amount").value.trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(to)) throw new Error("Enter a valid 0x address");
    if (!maxMode && (!/^\d+(\.\d+)?$/.test(amount) || !/[1-9]/.test(amount))) throw new Error("Enter an amount greater than zero");
    sendForm = { to, amount, token: $<HTMLSelectElement>("#asset").value, max: maxMode };
    sendStep = "review";
    await render();
  });
}

// ====================================================================== send review + network fee

/** Fee chosen on the review screen; reset each time a new send starts. */
let gasChoice: { level: GasLevel | "advanced"; adv?: { maxBaseGwei: string; priorityGwei: string; gasPriceGwei: string; gasLimit: string } } = {
  level: "market",
};
const LEVEL_NAMES: Record<GasLevel | "advanced", string> = { low: "Low", market: "Market", aggressive: "Aggressive", advanced: "Advanced" };

const gweiText = (wei: bigint | string) => {
  const v = Number(formatUnits(BigInt(wei), 9));
  return v >= 100 ? v.toFixed(0) : v >= 1 ? v.toFixed(2).replace(/\.?0+$/, "") : v.toPrecision(2);
};
const waitText = (min: number, max: number) => {
  const f = (s: number) => (s < 60 ? `${s} sec` : `${Math.round(s / 60)} min`);
  return min === max ? `~${f(min)}` : `${min < 60 && max < 60 ? min : f(min)} - ${f(max)}`;
};
/** Account group label like MetaMask: "Wallet 1" for phrase accounts, "Imported accounts" otherwise. */
const groupOf = (a: Account) => (a.type === "hd" ? `Wallet ${(a.wallet ?? 0) + 1}` : "Imported accounts");

/** The override sent to core for the current choice (undefined = let core pick). */
function gasOverride(opts: GasOptions | null): GasOverride | undefined {
  if (!opts) return undefined;
  if (gasChoice.level === "advanced" && gasChoice.adv) {
    const a = gasChoice.adv;
    const gasLimit = a.gasLimit.trim() || undefined;
    if (!opts.eip1559) return { gasPrice: parseUnits(a.gasPriceGwei || "0", 9).toString(), gasLimit };
    const priority = parseUnits(a.priorityGwei || "0", 9);
    return { maxFeePerGas: (parseUnits(a.maxBaseGwei || "0", 9) + priority).toString(), maxPriorityFeePerGas: priority.toString(), gasLimit };
  }
  const l = opts.levels[gasChoice.level as GasLevel];
  return opts.eip1559 ? { maxFeePerGas: l.maxFeePerGas, maxPriorityFeePerGas: l.maxPriorityFeePerGas } : { gasPrice: l.gasPrice };
}

/** Estimated fee (what is likely charged) and the cap, in wei, for a gas limit. */
function feeFor(opts: GasOptions, o: GasOverride, gasLimit: bigint) {
  const base = BigInt(opts.baseFee);
  if (!opts.eip1559 || o.gasPrice) {
    const p = BigInt(o.gasPrice ?? o.maxFeePerGas ?? "0");
    return { estimate: p * gasLimit, max: p * gasLimit };
  }
  const max = BigInt(o.maxFeePerGas!);
  const effective = base + BigInt(o.maxPriorityFeePerGas!);
  return { estimate: (effective < max ? effective : max) * gasLimit, max: max * gasLimit };
}

async function renderSendReview(ctx: Ctx) {
  const { account, network, accounts } = ctx;
  const [balances, opts] = await Promise.all([
    api.getBalances(account.address).catch(() => [] as TokenBalance[]),
    api.getGasOptions(network.chainId).catch(() => null),
  ]);
  const asset = balances.find((b) => (b.address ?? "") === sendForm.token);
  const symbol = asset?.symbol ?? network.nativeSymbol;
  const toAccount = accounts.find((a) => a.address.toLowerCase() === sendForm.to.toLowerCase());
  const party = (label: string, title: string, name: string, address: string) => `<div class="party">
      <span class="grow"><div class="muted">${esc(label)} ${esc(title)}</div><div class="party-name ellipsis">${esc(name)}</div></span>
      ${avatar(address, 36, "square")}
    </div>`;

  app.innerHTML = `<div class="screen" data-scope>
    ${titleBar("Review", "send")}
    <div class="scroll"><div class="pad stack" style="padding-top:12px">
      <div class="send-head">
        <span class="grow">
          <div class="muted">Sending</div>
          <div class="send-amount"><span id="send-amount">${esc(formatAmount(sendForm.amount, 8))}</span> ${esc(symbol)}</div>
          ${sendForm.max ? `<div class="muted small">Max${sendForm.token ? "" : " · network fee reserved from your balance"}</div>` : ""}
        </span>
        <span class="send-token-icon">${tokenIcon(symbol, network.name, tokenLogo(network.chainId, asset?.address ?? null, asset?.logo), nativeLogo(network.chainId))}</span>
      </div>
      <div class="card review-card">
        ${party("From", groupOf(account), account.name, account.address)}
        <div class="divider"></div>
        ${toAccount ? party("To", groupOf(toAccount), toAccount.name, toAccount.address) : party("To", "", shortAddress(sendForm.to), sendForm.to)}
      </div>
      <div class="card review-card row-between"><span class="muted">Network</span><span class="row" style="gap:8px">${networkIcon(network, 22)}${esc(network.name)}</span></div>
      <div class="card review-card">
        <div class="row-between">
          <span class="muted" id="fee-help" title="">Network fee ${icon.info(15)}</span>
          <button class="fee-edit" id="edit-fee" ${opts ? "" : "disabled"}>${icon.pencil(16)} <span id="fee">…</span> ${esc(network.nativeSymbol)}</button>
        </div>
        <div class="row-between" style="margin-top:12px"><span class="muted">Speed</span><span><span class="muted" id="speed-level">${LEVEL_NAMES[gasChoice.level]}</span> <span id="speed-time"></span></span></div>
      </div>
      <div class="error" data-error></div>
      <button class="link-btn hidden" id="use-max" style="align-self:flex-start;margin-top:-6px">Use Max instead</button>
    </div></div>
    <div class="footer btn-row"><button class="btn secondary" id="edit">Cancel</button><button class="btn" id="confirm-send" disabled>Confirm</button></div>
  </div>`;
  const back = () => ((sendStep = "form"), go("send"));
  $("#back").addEventListener("click", back);
  $("#edit").addEventListener("click", back);

  const override = gasOverride(opts);
  // Pin the network shown on this screen: if a site switches the wallet's chain meanwhile,
  // Confirm still sends on the reviewed network (never silently on another one).
  const req: SendRequest = { from: account.address, to: sendForm.to, amount: sendForm.amount, token: sendForm.token || undefined, max: sendForm.max, gas: override, chainId: network.chainId };
  let quote: FeeQuote | null = null;
  try {
    quote = await api.estimateSend(req);
  } catch (err) {
    const e = err as Error & { code?: string | number };
    $("[data-error]").textContent = friendlySendError(e, network.nativeSymbol);
    // Sending the whole native balance: offer Max, which leaves room for the fee automatically.
    if (e.code === "INSUFFICIENT_FUNDS" && !sendForm.token && !sendForm.max && /network fee/.test(e.message)) {
      $("#use-max").classList.remove("hidden");
      $("#use-max").scrollIntoView({ block: "nearest" });
    }
  }
  const gasLimit = BigInt(quote?.gasLimit ?? gasChoice.adv?.gasLimit ?? "21000");
  if (quote?.amount) $("#send-amount").textContent = formatAmount(quote.amount, 8);
  if (opts && override) {
    const f = feeFor(opts, override, gasLimit);
    $("#fee").textContent = formatAmount(formatUnits(f.estimate, network.nativeDecimals), 6);
    $("#fee-help").title = `Estimated fee. You pay at most ${formatAmount(formatUnits(f.max, network.nativeDecimals), 8)} ${network.nativeSymbol}.`;
    const lv = gasChoice.level === "advanced" ? null : opts.levels[gasChoice.level];
    $("#speed-time").textContent = lv ? `~${lv.minWaitSec} sec` : "";
  } else if (quote) {
    $("#fee").textContent = formatAmount(quote.maxFeeFormatted, 6);
  } else {
    $("#fee").textContent = "—";
  }
  $<HTMLButtonElement>("#confirm-send").disabled = !quote;
  if (opts) $("#edit-fee").addEventListener("click", () => editFeeSheet(ctx, opts, gasLimit));
  $("#use-max").addEventListener("click", () => {
    sendForm = { ...sendForm, max: true };
    void render();
  });
  onClick(document.querySelector("#confirm-send"), async () => {
    const { hash } = await api.send(req);
    sentHash = hash;
    sendStep = "done";
    await render();
  });
}

/**
 * One readable line for the review screen. Wallet errors (with a text code) are already written
 * for people; anything else from a node is translated, never shown raw.
 */
function friendlySendError(err: Error & { code?: string | number }, symbol: string): string {
  if (typeof err.code === "string") return err.message;
  const m = err.message ?? "";
  if (/insufficient funds/i.test(m)) return `Not enough ${symbol} to cover the amount plus the network fee.`;
  if (/revert|CALL_EXCEPTION/i.test(m)) return "The network says this transaction would fail. Check the address and amount, then try again.";
  if (/timeout|fetch|network/i.test(m)) return "Couldn't reach the network. Check your internet connection and try again.";
  return "This transaction can't be sent right now. Please try again.";
}

function editFeeSheet(ctx: Ctx, opts: GasOptions, gasLimit: bigint) {
  const { network } = ctx;
  const native = (wei: bigint) => `${formatAmount(formatUnits(wei, network.nativeDecimals), 9)} ${network.nativeSymbol}`;
  const levelRow = (l: GasLevel) => {
    const o = opts.levels[l];
    const ov = opts.eip1559 ? { maxFeePerGas: o.maxFeePerGas, maxPriorityFeePerGas: o.maxPriorityFeePerGas } : { gasPrice: o.gasPrice };
    const f = feeFor(opts, ov, gasLimit);
    const tip = opts.eip1559
      ? `Max fee ${gweiText(o.maxFeePerGas)} GWEI · priority ${gweiText(o.maxPriorityFeePerGas)} GWEI · you pay at most ${native(f.max)}`
      : `Gas price ${gweiText(o.gasPrice!)} GWEI`;
    return `<button class="fee-row ${gasChoice.level === l ? "selected" : ""}" data-level="${l}">
        <span class="grow"><div class="fee-name">${LEVEL_NAMES[l]}</div><div class="fee-time">${waitText(o.minWaitSec, o.maxWaitSec)}</div></span>
        <span class="end"><div class="fee-main">${esc(native(f.estimate))}</div><div class="fee-amount">max ${esc(native(f.max))}</div></span>
        <span class="fee-info" title="${esc(tip)}">${icon.info(18)}</span>
      </button>`;
  };
  const adv = gasChoice.adv;
  const advFee = gasChoice.level === "advanced" && adv ? feeFor(opts, gasOverride(opts)!, BigInt(adv.gasLimit || gasLimit.toString())) : null;
  const pos = { quiet: 15, stable: 50, busy: 88 }[opts.status];
  const sheet = openSheet(
    "Edit network fee",
    `<div id="fee-levels">
      ${(["low", "market", "aggressive"] as GasLevel[]).map(levelRow).join("")}
      <button class="fee-row ${gasChoice.level === "advanced" ? "selected" : ""}" data-level="advanced">
        <span class="grow"><div class="fee-name">Advanced</div><div class="fee-time">${advFee ? "Custom" : "Set your own fee"}</div></span>
        <span class="end"><div class="fee-main">${advFee ? esc(native(advFee.estimate)) : "--"}</div><div class="fee-amount">${advFee ? `max ${esc(native(advFee.max))}` : "--"}</div></span>
        <span class="fee-info" title="Set the max base fee, priority fee and gas limit yourself">${icon.info(18)}</span>
      </button>
    </div>
    <div class="pad hidden" id="fee-advanced" data-scope></div>
    <div class="net-status">
      <div class="muted">Network status</div>
      <div class="net-grid">
        <div><div class="net-val">${opts.eip1559 ? `${gweiText(opts.baseFee)} GWEI` : "—"}</div><div class="net-lbl">Base fee</div></div>
        <div><div class="net-val">${gweiText(opts.eip1559 ? opts.levels.market.maxPriorityFeePerGas : opts.levels.market.gasPrice!)} GWEI</div><div class="net-lbl">${opts.eip1559 ? "Priority fee" : "Gas price"}</div></div>
        <div><div class="gauge"><span style="left:${pos}%"></span></div><div class="net-lbl status-${opts.status}">${opts.status[0]!.toUpperCase() + opts.status.slice(1)}</div></div>
      </div>
      <p class="muted small center" style="margin:12px 0 0">Estimates from the last 20 blocks on ${esc(network.name)}.</p>
    </div>`,
  );
  sheet.querySelectorAll<HTMLElement>("[data-level]").forEach((b) =>
    b.addEventListener("click", () => {
      const level = b.dataset.level as GasLevel | "advanced";
      if (level === "advanced") return showAdvanced();
      gasChoice = { level, adv: gasChoice.adv };
      closeSheet();
      void render();
    }),
  );

  function showAdvanced() {
    const box = sheet.querySelector<HTMLElement>("#fee-advanced")!;
    sheet.querySelector("#fee-levels")!.classList.add("hidden");
    box.classList.remove("hidden");
    const m = opts.levels.market;
    const cur = gasChoice.adv ?? {
      maxBaseGwei: gweiText((BigInt(opts.baseFee) * 125n) / 100n),
      priorityGwei: gweiText(m.maxPriorityFeePerGas),
      gasPriceGwei: gweiText(m.gasPrice ?? "0"),
      gasLimit: gasLimit.toString(),
    };
    box.innerHTML = `<div class="stack" style="padding-bottom:12px">
        ${
          opts.eip1559
            ? `<label class="field"><span>Max base fee (GWEI) <span class="hint">current ${gweiText(opts.baseFee)}</span></span><input class="input" id="adv-base" inputmode="decimal" value="${esc(cur.maxBaseGwei)}" /></label>
               <label class="field"><span>Priority fee (GWEI) <span class="hint">market ${gweiText(m.maxPriorityFeePerGas)}</span></span><input class="input" id="adv-priority" inputmode="decimal" value="${esc(cur.priorityGwei)}" /></label>`
            : `<label class="field"><span>Gas price (GWEI) <span class="hint">market ${gweiText(m.gasPrice ?? "0")}</span></span><input class="input" id="adv-price" inputmode="decimal" value="${esc(cur.gasPriceGwei)}" /></label>`
        }
        <label class="field"><span>Gas limit <span class="hint">estimated ${gasLimit.toLocaleString()}</span></span><input class="input" id="adv-limit" inputmode="numeric" value="${esc(cur.gasLimit)}" /></label>
        <div class="muted small" id="adv-total"></div>
        <div class="notice hidden" id="adv-warn"></div>
        <div class="error" data-error></div>
        <div class="btn-row"><button class="btn secondary" id="adv-cancel">Back</button><button class="btn" id="adv-save">Save</button></div>
      </div>`;
    const val = (id: string) => (box.querySelector<HTMLInputElement>(id)?.value ?? "").trim();
    const read = () => ({ maxBaseGwei: val("#adv-base"), priorityGwei: val("#adv-priority"), gasPriceGwei: val("#adv-price"), gasLimit: val("#adv-limit") });
    const check = () => {
      const a = read();
      const num = /^\d+(\.\d{1,9})?$/;
      const warn = box.querySelector<HTMLElement>("#adv-warn")!;
      const msgs: string[] = [];
      try {
        if (!/^\d+$/.test(a.gasLimit) || BigInt(a.gasLimit) < 21000n) throw new Error("Gas limit must be a whole number, at least 21,000");
        if (opts.eip1559) {
          if (!num.test(a.maxBaseGwei) || !num.test(a.priorityGwei)) throw new Error("Enter fees in GWEI, e.g. 31.5");
          if (parseUnits(a.maxBaseGwei, 9) < BigInt(opts.baseFee)) msgs.push("Max base fee is below the current base fee: the transaction may wait until fees drop.");
          if (parseUnits(a.priorityGwei, 9) < BigInt(opts.levels.low.maxPriorityFeePerGas)) msgs.push("Priority fee is lower than recent blocks paid: it may be slow.");
        } else if (!num.test(a.gasPriceGwei)) {
          throw new Error("Enter the gas price in GWEI");
        }
        const saved = gasChoice;
        gasChoice = { level: "advanced", adv: a };
        const f = feeFor(opts, gasOverride(opts)!, BigInt(a.gasLimit));
        gasChoice = saved;
        box.querySelector("#adv-total")!.textContent = `Estimated ${native(f.estimate)} · at most ${native(f.max)}`;
        box.querySelector("[data-error]")!.textContent = "";
      } catch (err) {
        box.querySelector("[data-error]")!.textContent = (err as Error).message;
        box.querySelector("#adv-total")!.textContent = "";
        warn.classList.add("hidden");
        return null;
      }
      warn.textContent = msgs.join(" ");
      warn.classList.toggle("hidden", !msgs.length);
      return a;
    };
    box.querySelectorAll("input").forEach((i) => i.addEventListener("input", check));
    check();
    box.querySelector("#adv-cancel")!.addEventListener("click", () => {
      box.classList.add("hidden");
      sheet.querySelector("#fee-levels")!.classList.remove("hidden");
    });
    box.querySelector("#adv-save")!.addEventListener("click", () => {
      const a = check();
      if (!a) return;
      gasChoice = { level: "advanced", adv: a };
      closeSheet();
      void render();
    });
  }
}

function renderSendDone(ctx: Ctx) {
  const url = explorerTx(ctx.network, sentHash);
  app.innerHTML = `<div class="screen">
    <div class="scroll"><div class="hero" style="padding-top:72px">
      <div class="tx-icon" style="width:64px;height:64px;background:#143a24;color:var(--ok)">${icon.check(32)}</div>
      <h1>Transaction sent</h1>
      <p>It will show as confirmed in the token's transactions once the network includes it.</p>
      <p class="mono" style="margin-top:6px">${shortAddress(sentHash)}</p>
      ${url ? `<a href="${esc(url)}" target="_blank" rel="noopener">View on block explorer</a>` : ""}
    </div></div>
    <div class="footer btn-row">
      <button class="btn secondary" id="done-home">Done</button>
      <button class="btn" id="done-activity">View activity</button>
    </div>
  </div>`;
  const reset = () => {
    sendForm = { to: "", amount: "", token: "", max: false };
    sendStep = "form";
  };
  $("#done-home").addEventListener("click", () => (reset(), go("home")));
  $("#done-activity").addEventListener("click", () => {
    detailToken = sendForm.token;
    txFilter = "all";
    reset();
    go("token");
  });
}

// ====================================================================== receive

/** Receive: one row per network (same EVM address on each) with copy and QR actions. */
/** One receive destination: a network + the account's address on it. */
interface ReceiveEntry {
  key: string;
  name: string;
  icon: (size: number) => string;
  address: string;
  testnet: boolean;
}

function receiveEntries(ctx: Ctx, account: Account): ReceiveEntry[] {
  const evm = ctx.networks.map<ReceiveEntry>((n) => ({
    key: String(n.chainId),
    name: n.name,
    icon: (size) => networkIcon(n, size),
    address: account.address,
    testnet: !!n.testnet,
  }));
  const btc = ctx.btcNetworks
    .filter((n) => account.btc?.[n.id])
    .map<ReceiveEntry>((n) => ({
      key: n.id,
      name: n.name,
      icon: (size) => btcIcon(n, size),
      address: account.btc![n.id]!,
      testnet: !!n.testnet,
    }));
  // The network being shown goes first.
  const current = ctx.btc?.id ?? String(ctx.network.chainId);
  return [...evm, ...btc].sort((a, b) => Number(b.key === current) - Number(a.key === current));
}

function renderReceive(ctx: Ctx) {
  const { account } = ctx;
  const ordered = receiveEntries(ctx, account);
  app.innerHTML = `<div class="screen">
    ${titleBar("Receiving address", "home")}
    <label class="search">${icon.search()}<input id="net-search" placeholder="Search networks" autocomplete="off" spellcheck="false" /></label>
    <div class="scroll" id="receive-list">
      ${ordered
        .map(
          (n) => `<div class="list-item receive-row" data-net="${esc(n.key)}" data-name="${esc(n.name.toLowerCase())}">
            ${n.icon(40)}
            <span class="grow"><div class="primary ellipsis">${esc(n.name)}</div><div class="secondary">${shortAddress(n.address)}</div></span>
            <button class="icon-btn" data-copy="${esc(n.key)}" title="Copy address">${icon.copy(22)}</button>
            <button class="icon-btn" data-qr="${esc(n.key)}" title="Show QR code">${icon.qr(22)}</button>
          </div>`,
        )
        .join("")}
      <div class="empty hidden" id="net-none">No networks match your search</div>
    </div>
  </div>`;
  bindBack();

  const byId = (key: string) => ordered.find((n) => n.key === key)!;
  $<HTMLInputElement>("#net-search").addEventListener("input", (e) => {
    const q = (e.target as HTMLInputElement).value.trim().toLowerCase();
    let shown = 0;
    document.querySelectorAll<HTMLElement>("[data-net]").forEach((row) => {
      const match = !q || row.dataset.name!.includes(q) || row.dataset.net!.includes(q);
      row.classList.toggle("hidden", !match);
      if (match) shown++;
    });
    $("#net-none").classList.toggle("hidden", shown > 0);
  });
  document.querySelectorAll<HTMLElement>("[data-copy]").forEach((b) =>
    b.addEventListener("click", () => copy(byId(b.dataset.copy!).address, `${byId(b.dataset.copy!).name} address copied`)),
  );
  document.querySelectorAll<HTMLElement>("[data-qr]").forEach((b) =>
    b.addEventListener("click", () => qrDialog(account.name, byId(b.dataset.qr!))),
  );
}

function qrDialog(accountName: string, n: ReceiveEntry) {
  closeSheet();
  const overlay = document.createElement("div");
  overlay.className = "overlay center";
  overlay.innerHTML = `<div class="dialog" role="dialog" aria-modal="true" aria-label="${esc(n.name)} address">
    <button class="icon-btn close" data-close title="Close">${icon.close()}</button>
    <p class="dialog-title ellipsis">${esc(accountName)} / ${esc(n.name)}</p>
    <div class="qr-box">${qrSvg(n.address, 188)}<div class="qr-logo"><span>${n.icon(40)}</span></div></div>
    <h3>${esc(n.name)} Address</h3>
    <p class="desc">Use this address to receive tokens on ${esc(n.name)}${n.testnet ? " (test network)" : ""}</p>
    <div class="addr-full mono" id="qr-address">${highlightAddress(n.address)}</div>
    <button class="copy-link" id="qr-copy">Copy address ${icon.copy(18)}</button>
  </div>`;
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay || (e.target as Element).closest("[data-close]")) overlay.remove();
  });
  document.body.appendChild(overlay);
  overlay.querySelector("#qr-copy")!.addEventListener("click", () => copy(n.address, "Address copied"));
}

// ====================================================================== explore

/** Networks with token security reports, and CertiK's name for each (it doesn't accept chain ids). */
const AUDIT_CHAINS: Record<number, { name: string; certik: string }> = {
  1: { name: "Ethereum", certik: "eth" },
  56: { name: "BNB Chain", certik: "bsc" },
  137: { name: "Polygon", certik: "polygon" },
};
const isContract = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);
const AUDIT_PROVIDERS = {
  goplus: {
    name: "GoPlus",
    product: "Token Security Detection",
    logo: "G+",
    url: (chainId: number, token: string) => `https://console.gopluslabs.io/token-security/${chainId}/${token.toLowerCase()}`,
  },
  certik: {
    name: "CertiK",
    product: "Skynet Token Scan",
    logo: "C",
    url: (chainId: number, token: string) => `https://skynet.certik.com/tools/token-scan/${AUDIT_CHAINS[chainId]!.certik}/${token.toLowerCase()}`,
  },
} as const;

function renderExplore(ctx: Ctx) {
  const where = ctx.btc ? null : AUDIT_CHAINS[ctx.network.chainId];
  const card = (id: string, svg: string, title: string, sub: string, soon = false) =>
    `<button class="explore-card ${soon ? "soon" : ""}" id="${id}" ${soon ? 'aria-disabled="true"' : ""}>
      <span class="ex-icon">${svg}</span>
      <span class="grow"><div class="primary">${title}</div><div class="secondary">${sub}</div></span>
      ${soon ? `<em class="soon-pill static">Soon</em>` : icon.chevronRight()}
    </button>`;
  app.innerHTML = `<div class="screen">
    ${titleBar("Explore")}
    <div class="scroll"><div class="pad stack" style="padding-top:16px">
      ${card("ex-audit", icon.shield(24), "Audit", where ? `Check a token's contract on ${where.name} with GoPlus or CertiK` : "Check a token's contract with GoPlus or CertiK")}
      ${card("ex-gamify", icon.gamepad(24), "Gamify", "Earn rewards as you use PIKS", true)}
      ${card("ex-rwa", icon.building(24), "RWA", "Real-world assets", true)}
    </div></div>
    ${bottomNav("explore")}
  </div>`;
  bindNav();
  $("#ex-audit").addEventListener("click", () => void auditSheet(ctx));
  $("#ex-rwa").addEventListener("click", () => toast("RWA is coming soon"));
  $("#ex-gamify").addEventListener("click", () => toast("Gamify is coming soon"));
}

/**
 * Audit: open a token's GoPlus or CertiK report in a new tab. From Explore the user picks the
 * token; from a token's More menu (`lock`) it is that token, so only the two options show.
 */
async function auditSheet(ctx: Ctx, preset = "", lock = false) {
  const chain = ctx.btc ? null : AUDIT_CHAINS[ctx.network.chainId];
  if (!chain) {
    openSheet(
      "Audit",
      `<div class="empty">${icon.shield(40)}<div>Token audits are available on Ethereum, BNB Chain and Polygon.</div>
       <div class="small" style="margin-top:6px">Switch to one of those networks to audit its tokens.</div></div>`,
    );
    return;
  }
  const tokens = (await api.getTokens().catch(() => [] as Token[])).filter((t) => isContract(t.address));
  if (!tokens.length) {
    openSheet(
      "Audit",
      `<div class="empty">${icon.shield(40)}<div>No tokens on ${esc(chain.name)} to audit yet.</div>
       <div class="small" style="margin-top:6px">Import a token on Home, then audit it here.</div></div>`,
    );
    return;
  }
  const selected =
    tokens.find((t) => t.address.toLowerCase() === preset.toLowerCase()) ?? tokens.find((t) => t.symbol === "ACF") ?? tokens[0]!;
  const provider = (key: keyof typeof AUDIT_PROVIDERS) => {
    const pr = AUDIT_PROVIDERS[key];
    return `<button class="list-item" data-audit="${key}">
      <span class="provider-logo ${key}">${pr.logo}</span>
      <span class="grow"><div class="primary">${pr.name}</div><div class="secondary">${pr.product}</div></span>
      ${icon.explorer(18)}
    </button>`;
  };
  const tokenField = lock
    ? `<div class="origin-card">${tokenIcon(selected.symbol, chain.name, tokenLogo(ctx.network.chainId, selected.address), nativeLogo(ctx.network.chainId))}<span class="grow"><div style="font-weight:600">${esc(selected.symbol)}</div><div class="muted small">${esc(selected.name)} · ${esc(shortAddress(selected.address))}</div></span>
         <input type="hidden" id="audit-token" value="${esc(selected.address)}" /></div>`
    : `<label class="field"><span>Token on ${esc(chain.name)}</span>
         <select class="input" id="audit-token">${tokens
           .map((t) => `<option value="${esc(t.address)}" ${t.address === selected.address ? "selected" : ""}>${esc(t.symbol)} · ${esc(shortAddress(t.address))}</option>`)
           .join("")}</select></label>`;
  const sheet = openSheet(
    lock ? `Audit ${selected.symbol}` : "Audit",
    `<div class="pad stack" style="padding-bottom:8px">${tokenField}</div>
     <div class="list-label">Open the security report on</div>
     ${provider("goplus")}${provider("certik")}
     <p class="muted small pad">Reports come from independent third parties and open in a new tab. They help spot risks but don't guarantee a token is safe.</p>`,
  );
  sheet.querySelectorAll<HTMLElement>("[data-audit]").forEach((b) =>
    b.addEventListener("click", () => {
      const token = sheet.querySelector<HTMLSelectElement>("#audit-token")!.value;
      if (!isContract(token)) return;
      const url = AUDIT_PROVIDERS[b.dataset.audit as keyof typeof AUDIT_PROVIDERS].url(ctx.network.chainId, token);
      window.open(url, "_blank", "noopener");
    }),
  );
}

// ====================================================================== token detail

/** Token shown on the detail screen: "" = the native coin (or BTC while Bitcoin is shown), else the token address. */
let detailToken = "";
let txFilter: "all" | "in" | "out" | "pending" = "all";

/** SafePal-style token screen: balance and price, actions, and this token's transactions. */
async function renderTokenDetail(ctx: Ctx) {
  const { account, network, btc } = ctx;
  const my = seq;

  let symbol: string;
  let subtitle: string;
  let bigIcon: string;
  let amount: string;
  let usdLine = "";
  let ownAddress: string;
  let contract: string | null = null;

  if (btc) {
    const address = account.btc?.[btc.id];
    if (!address) return go("home");
    const [b, price] = await Promise.all([
      api.getBtcBalance(undefined, btc.id).catch(() => null),
      btc.testnet ? Promise.resolve(undefined) : api.getCoinPrices().then((p) => p.BTC?.price).catch(() => undefined),
    ]);
    if (my !== seq) return;
    symbol = btc.symbol;
    subtitle = btc.name;
    bigIcon = `<span class="td-token-icon">${tokenIcon(btc.symbol, btc.name, BTC_LOGO, BTC_LOGO)}</span>`;
    amount = b ? formatAmount(b.formatted, 8) : "—";
    if (b && price) usdLine = `${formatUsd(usdValue(b.total, btc.decimals, price))} | ${priceLabel(price)}`;
    ownAddress = address;
  } else {
    const [balances, prices] = await Promise.all([
      api.getBalances(account.address).catch(() => [] as TokenBalance[]),
      api.getPrices().catch(() => ({}) as Record<string, string>),
    ]);
    if (my !== seq) return;
    const b = balances.find((x) => (x.address ?? "").toLowerCase() === detailToken.toLowerCase());
    if (!b) return go("home");
    const price = b.address ? prices[b.address.toLowerCase()] : prices.native;
    symbol = b.symbol;
    subtitle = b.address ? `${b.name} · ${network.name}` : network.name;
    bigIcon = `<span class="td-token-icon">${tokenIcon(b.symbol, network.name, tokenLogo(network.chainId, b.address, b.logo), nativeLogo(network.chainId))}</span>`;
    amount = formatAmount(b.formatted, 6);
    if (price) usdLine = `${formatUsd(usdValue(b.raw, b.decimals, price))} | ${priceLabel(price)}`;
    ownAddress = account.address;
    contract = b.address;
  }

  const filters: [typeof txFilter, string][] = [
    ["all", "All"],
    ["in", "Receive"],
    ["out", "Send"],
    ["pending", "Pending"],
  ];
  app.innerHTML = `<div class="screen">
    <div class="titlebar">
      <button class="icon-btn" id="back" title="Back">${icon.back()}</button>
      <h1>${esc(symbol)}<span class="title-sub">${esc(subtitle)}</span></h1>
      <button class="icon-btn" id="td-refresh" title="Refresh">${icon.refresh(20)}</button>
    </div>
    <div class="scroll">
      <div class="td-account">${btc ? btcIcon(btc, 22) : avatar(account.address, 22)}<span class="ellipsis">${esc(account.name)} | ${shortAddress(ownAddress)}</span>
        <button class="icon-btn td-copy" id="td-copy" title="Copy address">${icon.copy(16)}</button></div>
      <div class="td-head">${bigIcon}<div class="grow"><div class="td-amount">${esc(amount)}</div><div class="td-usd">${esc(usdLine || symbol)}</div></div></div>
      <div class="round-actions">
        <button class="round-action" id="td-send"><span class="ra-icon">${icon.send()}</span><span>Send</span></button>
        <button class="round-action" id="td-receive"><span class="ra-icon">${icon.receive()}</span><span>Receive</span></button>
        <button class="round-action soon" id="td-swap" aria-disabled="true" title="Swap is coming soon"><span class="ra-icon">${icon.swap()}<em class="soon-pill">Soon</em></span><span>Swap</span></button>
        <button class="round-action" id="td-more"><span class="ra-icon">${icon.menu()}</span><span>More</span></button>
      </div>
      <h2 class="td-section">Transactions</h2>
      <div class="filter-row">${filters
        .map(([f, label]) => `<button class="filter-chip ${txFilter === f ? "active" : ""}" data-filter="${f}">${label}</button>`)
        .join("")}</div>
      <div id="td-txs"><div class="empty"><span class="spinner" style="margin:0 auto"></span></div></div>
    </div>
  </div>`;

  $("#back").addEventListener("click", () => go("home"));
  $("#td-refresh").addEventListener("click", () => void render());
  $("#td-copy").addEventListener("click", () => copy(ownAddress, "Address copied"));
  $("#td-send").addEventListener("click", () => {
    if (btc) {
      btcForm = { to: "", amount: "", max: false };
      btcStep = "form";
    } else {
      sendForm = { to: "", amount: "", token: contract ?? "", max: false };
      sendStep = "form";
      gasChoice = { level: "market" };
    }
    go("send");
  });
  $("#td-receive").addEventListener("click", () => go("receive"));
  $("#td-swap").addEventListener("click", () => toast("Swap is coming soon"));
  $("#td-more").addEventListener("click", () => tokenMoreSheet(ctx, { symbol, contract }));
  document.querySelectorAll<HTMLElement>("[data-filter]").forEach((b) =>
    b.addEventListener("click", () => {
      txFilter = b.dataset.filter as typeof txFilter;
      document.querySelectorAll<HTMLElement>("[data-filter]").forEach((x) => x.classList.toggle("active", x === b));
      void loadTxs();
    }),
  );

  const empty = () =>
    `<div class="empty">${icon.search(36)}<div>No transactions</div>${
""
    }</div>`;
  const show = (html: string) => {
    const box = document.querySelector<HTMLElement>("#td-txs");
    if (!box || my !== seq) return;
    box.innerHTML = html;
  };

  let evmItems: TxRecord[] | null = null;
  let btcItems: BtcTx[] | null = null;
  const loadTxs = async () => {
    try {
      if (btc) {
        btcItems ??= await api.getBtcActivity(undefined, btc.id);
        const items = btcItems.filter((t) =>
          txFilter === "all" ? true : txFilter === "pending" ? t.status === "pending" : txFilter === "in" ? t.direction === "in" : t.direction !== "in",
        );
        show(items.length ? items.slice(0, 50).map((t) => btcActivityRow(t, btc)).join("") : empty());
      } else {
        // An approval is listed on the token it approved (it costs the network coin, but is about the token).
        evmItems ??= (await api.getActivity(account.address)).filter(
          (r) => (r.token ?? r.approvedToken?.address ?? "").toLowerCase() === (contract ?? "").toLowerCase(),
        );
        const items = evmItems.filter((r) =>
          txFilter === "all" ? true : txFilter === "pending" ? r.status === "pending" : txFilter === "in" ? r.direction === "in" : r.direction !== "in",
        );
        show(
          (items.length ? activityList(items.slice(0, 50), network) : empty()) +
            // With the PIKS API, history includes incoming transfers; without it only this wallet's sends show.
            (import.meta.env.VITE_PIKS_API_URL
              ? ""
              : `<p class="muted small center pad" style="padding-top:4px;padding-bottom:16px">Incoming transfers will be listed once a history provider is connected.</p>`),
        );
      }
    } catch (err) {
      show(`<div class="empty error">${esc((err as Error).message)}</div>`);
    }
  };
  await loadTxs();
  // Pick up confirmations of pending EVM sends, then redraw if anything changed.
  if (!btc && (await api.refreshPendingTransactions().catch(() => 0)) > 0 && my === seq) {
    evmItems = null;
    await loadTxs();
  }
}

/** Token screen → More: Audit this token (GoPlus / CertiK). */
function tokenMoreSheet(ctx: Ctx, t: { symbol: string; contract: string | null }) {
  const row = (id: string, svg: string, title: string, sub: string, off: boolean) =>
    `<button class="sheet-option${off ? " off" : ""}" id="${id}" ${off ? 'aria-disabled="true"' : ""}>
      <span class="sheet-option-icon">${svg}</span>
      <span class="grow"><div class="primary">${title}</div><div class="secondary">${sub}</div></span>
      ${off ? "" : icon.chevronRight()}
    </button>`;
  // Why this token can't be audited, if it can't (shown instead of opening the sheet).
  const noAudit =
    ctx.btc || !t.contract
      ? `${t.symbol} is a native coin, so it has no token contract to audit`
      : !AUDIT_CHAINS[ctx.network.chainId]
        ? "Audits are available on Ethereum, BNB Chain and Polygon"
        : "";
  const sheet = openSheet(
    t.symbol,
    `<div class="sheet-options">${row("more-audit", icon.shield(22), "Audit token", noAudit ? esc(noAudit) : `Check ${esc(t.symbol)} with GoPlus or CertiK`, !!noAudit)}</div>`,
  );
  sheet.querySelector("#more-audit")!.addEventListener("click", () => {
    if (noAudit) return;
    void auditSheet(ctx, t.contract!, true); // replaces this sheet
  });
}

function btcActivityRow(t: BtcTx, n: BtcNetworkConfig): string {
  const label = t.direction === "in" ? "Received" : t.direction === "self" ? "Sent to self" : "Sent";
  const amount = formatAmount(formatUnits(BigInt(t.value), 8), 8);
  // Self-transfers only cost the fee, shown as a negative amount; never print "-0".
  const sign = BigInt(t.value) === 0n ? "" : t.direction === "in" ? "+" : "-";
  const status = t.status === "confirmed" ? "Confirmed" : "Pending";
  const who =
    t.direction === "self" ? " · fee only" : t.counterparty ? ` · ${t.direction === "in" ? "from" : "to"} ${shortAddress(t.counterparty)}` : "";
  const key = `btc:${n.id}:${t.txid}`;
  txRows.set(key, () => btcTxDetail(t, n, `${label} ${n.symbol}`, `${sign}${amount} ${n.symbol}`));
  return `<div class="list-item activity-row" role="button" tabindex="0" data-tx="${esc(key)}">
    <span class="tx-icon">${t.direction === "in" ? icon.receive(20) : icon.send(20)}</span>
    <span class="grow">
      <div class="primary">${label} ${esc(n.symbol)}</div>
      <div class="secondary ellipsis"><span class="status ${t.status}">${status}</span> · ${timeAgo(t.timestamp)}${esc(who)}</div>
    </span>
    <span class="end"><div class="primary">${sign}${esc(amount)}</div><div class="secondary">${esc(n.symbol)}</div></span>
  </div>`;
}

/**
 * One activity row, like MetaMask: what happened ("Sent POL", "Received mUSDT", "Approved spending
 * cap", "Contract interaction"), with whom ("To 0x…", "From 0x…", "With 0x…"), and the amount.
 */
function activityRow(r: TxRecord, network: NetworkConfig): string {
  const kind = r.kind ?? (r.direction === "in" ? "receive" : "send");
  let amount = "";
  try {
    if (BigInt(r.value) > 0n) amount = `${formatAmount(formatUnits(BigInt(r.value), r.decimals), 6)} ${r.symbol}`;
  } catch {
    /* no amount */
  }
  const party = (label: string, addr: string) => (addr ? `${label} ${shortAddress(addr)}` : "");
  const coin = tokenIcon(r.symbol, network.name, tokenLogo(network.chainId, r.token), nativeLogo(network.chainId));
  let face = coin;
  let title: string;
  let who: string;
  let value = "";
  switch (kind) {
    case "receive":
      title = `Received ${esc(r.symbol)}`;
      who = party("From", r.from);
      value = amount ? `+${amount}` : "";
      break;
    case "approve":
      face = `<span class="tx-icon">${icon.check(20)}</span>`;
      title = "Approved spending cap";
      who = esc(r.approvedToken?.symbol ?? "");
      break;
    case "contract":
      face = `<span class="tx-icon">${icon.file(20)}</span>`;
      title = "Contract interaction";
      who = party("With", r.to);
      value = amount ? `-${amount}` : "";
      break;
    default:
      title = r.direction === "self" ? `Sent ${esc(r.symbol)} to yourself` : `Sent ${esc(r.symbol)}`;
      who = party("To", r.to);
      value = amount ? `${r.direction === "self" ? "" : "-"}${amount}` : "";
  }
  // Like MetaMask: only an unfinished or unsuccessful status is spelled out.
  const status = r.status === "confirmed" ? "" : `<span class="status ${esc(r.status)}">${esc(r.status[0]!.toUpperCase() + r.status.slice(1))}</span>${who ? " · " : ""}`;
  let site = "";
  try {
    if (r.origin) site = ` · via ${new URL(r.origin).host}`;
  } catch {
    /* ignore */
  }
  const key = `evm:${r.chainId}:${r.hash}:${r.token ?? ""}:${kind}`;
  txRows.set(key, () => evmTxDetail(r, network, { kind, title, face, value }));
  return `<div class="list-item activity-row" role="button" tabindex="0" data-tx="${esc(key)}" title="${esc(`${r.timestamp ? new Date(r.timestamp).toLocaleString() : ""}${site}`)}">
    ${face}
    <span class="grow"><div class="primary ellipsis">${title}</div><div class="secondary ellipsis">${status}${who}</div></span>
    ${value ? `<span class="end"><div class="primary">${esc(value)}</div></span>` : ""}
  </div>`;
}

// ---------------------------------------------------------------- transaction details

/** Activity rows on screen: key -> builds that transaction's detail page. */
const txRows = new Map<string, () => TxDetail>();

interface TxDetail {
  title: string;
  face: string;
  /** Signed amount ("-0.1 POL"), or "" */
  value: string;
  rows: [label: string, html: string][];
  /** Shown under a line, like MetaMask's "Total amount". */
  total?: [label: string, html: string];
  explorer: string | null;
}

/** "Koundinyasa (0x9a50…1fb17)" for our accounts and contacts, else the short address. */
function partyLabel(address: string, network: string): string {
  if (!address) return "—";
  const lower = address.toLowerCase();
  const mine = lastCtx?.accounts.find((a) => a.address.toLowerCase() === lower || Object.values(a.btc ?? {}).some((b) => b?.toLowerCase() === lower));
  const known = mine?.name ?? contactNames.get(`${network}|${lower}`);
  const copyBtn = `<button class="tx-copy" data-copy="${esc(address)}" title="Copy address">${icon.copy(14)}</button>`;
  return `<span class="tx-party">${avatar(address, 18)}<span>${known ? `${esc(known)} <span class="muted">(${esc(shortAddress(address))})</span>` : esc(shortAddress(address))}</span>${copyBtn}</span>`;
}

/** Contact names by "network|address", loaded when a detail page opens. */
const contactNames = new Map<string, string>();
async function loadContactNames() {
  try {
    contactNames.clear();
    for (const c of await api.getContacts()) for (const a of c.addresses) contactNames.set(`${a.network}|${a.address.toLowerCase()}`, c.name);
  } catch {
    /* names are optional */
  }
}

function statusLabel(status: string): string {
  return `<span class="status ${esc(status)}">${esc(status[0]!.toUpperCase() + status.slice(1))}</span>`;
}

function dateLabel(ms: number): string {
  return ms ? esc(new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })) : "—";
}

function evmTxDetail(r: TxRecord, network: NetworkConfig, row: { kind: string; title: string; face: string; value: string }): TxDetail {
  const netKey = `eip155:${network.chainId}`;
  const rows: TxDetail["rows"] = [
    ["Status", statusLabel(r.status)],
    ["Date", dateLabel(r.timestamp)],
    ["From", partyLabel(r.from, netKey)],
    [row.kind === "contract" || row.kind === "approve" ? "Contract" : "To", partyLabel(r.to, netKey)],
  ];
  if (row.kind === "approve" && r.approvedToken) rows.push(["Token", esc(r.approvedToken.symbol)]);
  rows.push(["Network", `<span class="tx-party">${networkIcon(network, 18)}<span>${esc(network.name)}</span></span>`]);
  if (r.nonce !== undefined) rows.push(["Nonce", String(r.nonce)]);
  try {
    if (r.origin) rows.push(["Requested by", esc(new URL(r.origin).host)]);
  } catch {
    /* ignore */
  }
  rows.push(["Transaction ID", `<button class="tx-hash" data-copy="${esc(r.hash)}" title="Copy transaction ID">${esc(shortAddress(r.hash))}${icon.copy(14)}</button>`]);
  return {
    title: row.title,
    face: row.face,
    value: row.value,
    rows,
    total: row.value ? ["Total amount", esc(row.value.replace(/^[+-]/, ""))] : undefined,
    explorer: explorerTx(network, r.hash),
  };
}

function btcTxDetail(t: BtcTx, n: BtcNetworkConfig, title: string, value: string): TxDetail {
  const netKey = `bip122:${n.id}`;
  const me = lastCtx?.account.btc?.[n.id] ?? "";
  const other = t.counterparty;
  const [from, to] = t.direction === "in" ? [other, me] : [me, t.direction === "self" ? me : other];
  const fee = (() => {
    try {
      return BigInt(t.fee) > 0n ? `${formatAmount(formatUnits(BigInt(t.fee), 8), 8)} ${n.symbol}` : "";
    } catch {
      return "";
    }
  })();
  const rows: TxDetail["rows"] = [
    ["Status", statusLabel(t.status)],
    ["Date", dateLabel(t.timestamp)],
    ["From", partyLabel(from ?? "", netKey)],
    ["To", partyLabel(to ?? "", netKey)],
    ["Network", `<span class="tx-party">${btcIcon(n, 18)}<span>${esc(n.name)}</span></span>`],
    ...(fee && t.direction !== "in" ? ([["Network fee", esc(fee)]] as TxDetail["rows"]) : []),
    ["Transaction ID", `<button class="tx-hash" data-copy="${esc(t.txid)}" title="Copy transaction ID">${esc(shortAddress(t.txid))}${icon.copy(14)}</button>`],
  ];
  return {
    title,
    face: `<span class="tx-icon">${t.direction === "in" ? icon.receive(20) : icon.send(20)}</span>`,
    value,
    rows,
    total: value ? ["Total amount", esc(value.replace(/^[+-]/, ""))] : undefined,
    explorer: `${n.explorerUrl}/tx/${t.txid}`,
  };
}

function closeTxDetail() {
  document.querySelector(".tx-page")?.remove();
}

/** Full-screen page on top of the list (so going back keeps the list and its scroll). */
async function openTxDetail(build: () => TxDetail) {
  await loadContactNames();
  const d = build();
  closeTxDetail();
  const page = document.createElement("div");
  page.className = "tx-page";
  page.innerHTML = `<div class="screen">
    <div class="titlebar">
      <button class="icon-btn" data-tx-back title="Back">${icon.back()}</button>
      <h1>${d.title}</h1>
      <span class="icon-btn placeholder" aria-hidden="true"></span>
    </div>
    <div class="scroll pad">
      <div class="tx-head">${d.face}${d.value ? `<span class="tx-amount">${esc(d.value)}</span>` : ""}</div>
      <div class="tx-rows">${d.rows.map(([k, v]) => `<div><span>${esc(k)}</span><span>${v}</span></div>`).join("")}</div>
      ${d.total ? `<div class="tx-rows tx-total"><div><span>${esc(d.total[0])}</span><span>${d.total[1]}</span></div></div>` : ""}
    </div>
    ${d.explorer ? `<div class="footer"><a class="btn secondary" href="${esc(d.explorer)}" target="_blank" rel="noopener">${icon.explorer(18)} View on block explorer</a></div>` : ""}
  </div>`;
  page.addEventListener("click", (e) => {
    const t = e.target as Element;
    if (t.closest("[data-tx-back]")) return closeTxDetail();
    const c = t.closest<HTMLElement>("[data-copy]");
    if (c) void copy(c.dataset.copy!, "Copied");
  });
  document.body.appendChild(page);
  page.querySelector<HTMLElement>("[data-tx-back]")?.focus();
}

document.addEventListener("click", (e) => {
  const row = (e.target as Element).closest<HTMLElement>("[data-tx]");
  const build = row && txRows.get(row.dataset.tx!);
  if (build) void openTxDetail(build);
});
document.addEventListener("keydown", (e) => {
  const el = e.target as HTMLElement;
  if (e.key === "Escape" && document.querySelector(".tx-page")) return closeTxDetail();
  if ((e.key === "Enter" || e.key === " ") && el.matches?.("[data-tx]")) {
    e.preventDefault();
    el.click();
  }
});

/** Activity rows under date headings ("Dec 2, 2026"), newest first. */
function activityList(items: TxRecord[], network: NetworkConfig): string {
  let html = "";
  let day = "";
  for (const r of items) {
    const d = r.timestamp ? new Date(r.timestamp).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "Earlier";
    if (d !== day) {
      day = d;
      html += `<div class="list-label activity-date">${esc(d)}</div>`;
    }
    html += activityRow(r, network);
  }
  return html;
}

// ====================================================================== sites

function renderSites(_ctx: Ctx) {
  app.innerHTML = `<div class="screen" data-scope>
    ${titleBar("Connected dApps")}
    <div class="scroll"><div id="sites"><div class="empty"><span class="spinner" style="margin:0 auto"></span></div></div>
      <div class="pad"><div class="error" data-error></div></div></div>
    ${bottomNav("sites")}
  </div>`;
  bindNav();
  const my = seq;
  const load = async () => {
    const sites = await api.getConnectedSites();
    if (my !== seq) return;
    $("#sites").innerHTML = sites.length
      ? sites
          .map(
            (s) => `<div class="list-item">
              ${siteIcon(s.origin)}
              <span class="grow"><div class="primary ellipsis">${esc(s.origin.replace(/^https?:\/\//, ""))}</div>
                <div class="secondary">${s.accounts.length} account${s.accounts.length === 1 ? "" : "s"} · since ${timeAgo(s.connectedAt)}</div></span>
              <button class="btn secondary small" data-origin="${esc(s.origin)}">Disconnect</button>
            </div>`,
          )
          .join("")
      : `<div class="empty">${icon.globe(40)}<div>No dApps connected</div><div class="small" style="margin-top:4px">dApps you connect to will appear here.</div></div>`;
    document.querySelectorAll<HTMLElement>("[data-origin]").forEach((b) =>
      onClick(b, async () => {
        await api.disconnectSite(b.dataset.origin!);
        toast("Disconnected");
        await load();
      }),
    );
  };
  void load();
}

// ====================================================================== settings

function renderSettings(ctx: Ctx) {
  const item = (id: string, svg: string, title: string, sub: string, danger = false, badge = "") =>
    `<button class="list-item ${badge ? "attention-item" : ""}" id="${id}" ${danger ? 'style="color:var(--bad)"' : ""}>
      <span class="tx-icon" ${danger ? 'style="color:var(--bad)"' : ""}>${svg}</span>
      <span class="grow"><div class="primary">${title}</div><div class="secondary">${sub}</div></span>
      ${badge ? `<span class="dot-inline">${badge}</span>` : ""}${icon.chevronRight()}
    </button>`;
  const panel = (id: string, body: string) =>
    `<div class="pad stack hidden" id="panel-${id}" data-scope style="padding-bottom:16px">${body}<div class="error" data-error></div></div>`;

  const walletCount = new Set(ctx.accounts.filter((a) => a.type === "hd").map((a) => a.wallet ?? 0)).size;
  app.innerHTML = `<div class="screen">
    ${titleBar("Settings")}
    <div class="scroll">
      ${
        ctx.state.backedUp
          ? ""
          : `<div class="list-label attention-label">Needs attention</div>
             ${item("set-backup", icon.shield(), "Back up recovery phrase", "Not backed up yet · protects your funds if you lose this device", false, "1")}`
      }
      <div class="list-label">Display</div>
      ${viewMode !== "panel" && sidePanelApi() ? item("set-panel", icon.sidePanel(), "Open in side panel", "Stays open while you use websites") : ""}
      ${viewMode !== "tab" ? item("set-tab", icon.expand(), "Open in a browser tab", "Full page that never closes on its own") : ""}
      ${
        sidePanelApi()
          ? `<label class="list-item toggle-row"><span class="tx-icon">${icon.sidePanel()}</span>
               <span class="grow"><div class="primary">Always open in side panel</div><div class="secondary">The toolbar icon opens the side panel instead of the popup</div></span>
               <input type="checkbox" class="switch" id="panel-default" /></label>`
          : `<p class="muted small pad" style="margin:4px 0 8px">This browser doesn't support extension side panels. Use "Open in a browser tab" instead.</p>`
      }
      <div class="list-label">Accounts</div>
      ${item("set-add", icon.plus(), "Add account", `Derive account ${ctx.accounts.filter((a) => a.type === "hd").length + 1} from your phrase`)}
      ${item("set-pk", icon.key(), "Import private key", "Add an account from a private key")}
      ${item("set-wallet", icon.wallet(), "Import another wallet", "Add accounts from another recovery phrase")}
      <div class="list-label">Contacts</div>
      ${item("set-book", icon.book(), "Address book", "Saved addresses with nicknames")}
      <div class="list-label">Security</div>
      ${item("set-reveal", icon.eye(), "Reveal recovery phrase", "Requires your password")}
      ${panel(
        "reveal",
        `${
          walletCount > 1
            ? `<select class="input" id="reveal-wallet">${Array.from({ length: walletCount }, (_, i) => `<option value="${i}">Wallet ${i + 1}${i === 0 ? " (primary)" : ""}</option>`).join("")}</select>`
            : ""
        }
         <input class="input" id="reveal-pw" type="password" placeholder="Password" />
         <button class="btn" id="reveal">Show phrase</button>
         <div id="revealed"></div>`,
      )}
      <div id="passkey-setting"></div>
      ${item("set-pw", icon.lock(), "Change password", "Re-encrypts the vault key only")}
      ${panel(
        "pw",
        `<input class="input" id="old-pw" type="password" placeholder="Current password" />
         <input class="input" id="new-pw-1" type="password" placeholder="New password (min 8 characters)" autocomplete="new-password" />
         <input class="input" id="new-pw-2" type="password" placeholder="Confirm new password" autocomplete="new-password" />
         <button class="btn" id="change-pw">Change password</button>`,
      )}
      ${item("set-lock", icon.lock(), "Lock wallet", "Auto-locks after 15 minutes idle")}
      <div class="list-label">Privacy</div>
      <label class="list-item toggle-row"><span class="tx-icon">${icon.search()}</span>
        <span class="grow"><div class="primary">Decode contract calls</div><div class="secondary">Show the function name and inputs when a dApp asks you to confirm a transaction. Sends the contract address to Sourcify and 4byte.directory</div></span>
        <input type="checkbox" class="switch" id="decode-calls" ${ctx.state.decodeContractCalls ? "checked" : ""} /></label>
      <div class="list-label">Danger zone</div>
      ${item("set-reset", icon.trash(), "Reset wallet", "Delete this wallet from the browser", true)}
      <p class="muted small center" style="padding:16px">PIKS ${esc(browser.runtime.getManifest().version)}</p>
    </div>
    ${bottomNav("settings")}
  </div>`;
  bindNav();

  const toggle = (id: string) => {
    const p = $(`#panel-${id}`);
    p.classList.toggle("hidden");
    p.querySelector<HTMLInputElement>("input")?.focus();
  };

  onClick(document.querySelector("#set-add"), async () => {
    const a = await api.addAccount();
    await api.selectAccount(a.address);
    toast(`${a.name} added`);
    go("home");
  });
  $<HTMLInputElement>("#decode-calls").addEventListener("change", (e) => {
    const box = e.currentTarget as HTMLInputElement;
    api.setDecodeContractCalls(box.checked).catch((err) => {
      box.checked = !box.checked;
      toast((err as Error).message);
    });
  });
  $("#set-pk").addEventListener("click", () => go("import-key"));
  $("#set-book").addEventListener("click", () => {
    contactReturn = "address-book";
    go("address-book");
  });
  $("#set-wallet").addEventListener("click", () => go("import-wallet"));

  document.querySelector("#set-backup")?.addEventListener("click", () => go("unlock-backup"));
  $("#set-reveal").addEventListener("click", () => toggle("reveal"));
  onClick(document.querySelector("#reveal"), async () => {
    const wallet = Number(document.querySelector<HTMLSelectElement>("#reveal-wallet")?.value ?? 0);
    const words = await api.revealPhrase($<HTMLInputElement>("#reveal-pw").value, wallet);
    $("#revealed").innerHTML = `<div class="notice bad">${icon.warn()}<span>Never share these words. Anyone with them controls your funds.</span></div>
      <div class="words" style="margin-top:10px">${words.map((w, i) => `<span><i>${i + 1}</i>${esc(w)}</span>`).join("")}</div>
      ${sensitiveCopyBlock("copy-revealed")}`;
    bindSensitiveCopy("copy-revealed", () => words.join(" "));
  });
  enterTo(document.querySelector("#reveal-pw"), document.querySelector("#reveal"));

  $("#set-pw").addEventListener("click", () => toggle("pw"));
  onClick(document.querySelector("#change-pw"), async () => {
    const next = $<HTMLInputElement>("#new-pw-1").value;
    if (next !== $<HTMLInputElement>("#new-pw-2").value) throw new Error("New passwords do not match");
    await api.changePassword($<HTMLInputElement>("#old-pw").value, next);
    toast("Password changed");
    go("settings");
  });

  onClick(document.querySelector("#set-panel"), async () => {
    await openSidePanel();
    if (viewMode === "popup") window.close();
  });
  onClick(document.querySelector("#set-tab"), async () => {
    await openInTab();
    if (viewMode === "popup") window.close();
  });
  // Touch ID unlock: only where the browser + device support passkeys with PRF.
  void passkeySupported().then((ok) => {
    const slot = document.querySelector<HTMLElement>("#passkey-setting");
    if (!slot) return;
    if (!ok) {
      slot.innerHTML = `<p class="muted small pad" style="margin:4px 0 8px">Touch ID unlock isn't available in this browser or on this device.</p>`;
      return;
    }
    slot.innerHTML = `<label class="list-item toggle-row"><span class="tx-icon">${icon.fingerprint()}</span>
        <span class="grow"><div class="primary">Unlock with ${biometricName}</div><div class="secondary">Use ${biometricName} instead of typing your password. Your password still works.</div></span>
        <input type="checkbox" class="switch" id="passkey-toggle" ${ctx.state.passkeyUnlock ? "checked" : ""} /></label>`;
    const toggle = $<HTMLInputElement>("#passkey-toggle");
    toggle.addEventListener("change", () => {
      if (toggle.checked) {
        toggle.checked = false; // only on once setup succeeds
        passkeySetupSheet();
      } else {
        toggle.checked = true;
        void (async () => {
          if (!confirm(`Turn off unlock with ${biometricName}? You'll unlock with your password.`)) return;
          await api.disablePasskeyUnlock();
          toast(`${biometricName} unlock turned off`);
          await render();
        })();
      }
    });
  });
  const panelDefault = document.querySelector<HTMLInputElement>("#panel-default");
  if (panelDefault) {
    void getSidePanelDefault().then((on) => (panelDefault.checked = on));
    panelDefault.addEventListener("change", async () => {
      await setSidePanelDefault(panelDefault.checked);
      toast(panelDefault.checked ? "The toolbar icon now opens the side panel" : "The toolbar icon now opens the popup");
    });
  }
  onClick(document.querySelector("#set-lock"), async () => {
    passkeyAutoPrompted = true;
    await api.lock();
    view = "home";
    await render();
  });
  onClick(document.querySelector("#set-reset"), async () => {
    if (confirm("Reset deletes the wallet from this browser. Only your recovery phrase can restore it. Continue?")) {
      await api.resetWallet();
      view = "home";
      await render();
    }
  });
}

// ====================================================================== boot

// ====================================================================== drafts
// Like MetaMask: the popup closes whenever the page is clicked, so remember where the user was
// (screen + unfinished send) and reopen there. Session storage only (gone when the browser
// closes), cleared on lock, expires after 10 minutes. Never contains passwords, keys or phrases.

/** Screens that can be reopened; secret or import screens reopen on their safe parent screen. */
const RESTORE_AS: Partial<Record<View, View>> = {
  home: "home",
  explore: "explore",
  token: "token",
  sites: "sites",
  settings: "settings",
  send: "send",
  receive: "receive",
  accounts: "accounts",
  "add-wallet": "add-wallet",
  "import-wallet": "add-wallet",
  "import-key": "add-wallet",
  "account-details": "account-details",
  "account-keys": "account-details",
  "account-phrase": "account-details",
  "address-book": "address-book",
  "contact-edit": "address-book",
};

interface Draft {
  v: 1;
  savedAt: number;
  view: View;
  sendForm: typeof sendForm;
  sendStep: "form" | "review";
  btcForm: typeof btcForm;
  btcStep: "form" | "review";
  gasChoice: typeof gasChoice;
  detailsAddress: string;
  detailToken?: string;
}

let draftTimer: number | undefined;
/** Mirrors the wallet's lock state; drafts are only written while unlocked. */
let walletUnlocked = false;
/** Debounced: called on every render and while typing. */
function saveDraft() {
  window.clearTimeout(draftTimer);
  draftTimer = window.setTimeout(() => void writeDraft(), 150);
}

async function writeDraft() {
  if (!walletUnlocked) return; // locked: the background has cleared the draft; don't bring it back
  const target = RESTORE_AS[view];
  if (!target) return clearDraft();
  // A finished send is not a draft: reopen on Home.
  const finished = view === "send" && (sendStep === "done" || btcStep === "done");
  const d: Draft = {
    v: 1,
    savedAt: Date.now(),
    view: finished ? "home" : target,
    sendForm: finished ? { to: "", amount: "", token: "", max: false } : sendForm,
    sendStep: sendStep === "review" && !finished ? "review" : "form",
    btcForm: finished ? { to: "", amount: "", max: false } : btcForm,
    btcStep: btcStep === "review" && !finished ? "review" : "form",
    gasChoice,
    detailsAddress,
    detailToken,
  };
  await browser.storage.session.set({ [DRAFT_KEY]: d }).catch(() => {});
}

async function clearDraft() {
  window.clearTimeout(draftTimer);
  await browser.storage.session.remove(DRAFT_KEY).catch(() => {});
}

async function restoreDraft() {
  try {
    const d = (await browser.storage.session.get(DRAFT_KEY))[DRAFT_KEY] as Draft | undefined;
    if (!d || d.v !== 1 || Date.now() - d.savedAt > DRAFT_TTL_MS || !RESTORE_AS[d.view]) return;
    view = d.view;
    sendForm = { ...sendForm, ...d.sendForm };
    sendStep = d.sendStep;
    btcForm = { ...btcForm, ...d.btcForm };
    btcStep = d.btcStep;
    gasChoice = d.gasChoice ?? gasChoice;
    detailsAddress = d.detailsAddress ?? "";
    detailToken = d.detailToken ?? "";
  } catch {
    // No draft (or storage unavailable): start on Home.
  }
}

// ====================================================================== boot

onWalletEvent((e) => {
  if (e.type !== "stateChanged") return;
  walletUnlocked = e.state.unlocked;
  // Locking always takes over the screen (even mid-send); other state changes do not
  // interrupt a send that is past its form.
  if (!e.state.unlocked || !(view === "send" && sendStep !== "form")) void render();
});
void restoreDraft().finally(() => void render());

// Side panel: dApp requests from this window are shown here (see linkPanel), not in a second window.
if (viewMode === "panel") {
  // The background also sends this right away if a request is waiting and no other screen shows it.
  linkPanel("wallet", { onShowApprovals: () => location.assign(PANEL_APPROVAL_URL) });
}
