import type { Account, Approval, DecodedCall, DecodedParam, NetworkConfig } from "@acf/core";
import { formatUnits } from "ethers";
import "../../lib/theme.css";
import { browser, type Browser } from "wxt/browser";
import { api, onWalletEvent } from "../../lib/api-client";
import { KEEPALIVE_PING_MS, KEEPALIVE_PORT } from "../../lib/protocol";
import { PANEL_WALLET_URL, linkPanel } from "../../lib/panel-link";
import { $, esc } from "../../lib/dom";
import { biometricName, isPasskeyCancel, unlockWithPasskey } from "../../lib/passkey-client";
import { avatar, enterTo, formatAmount, icon, networkIcon, onClick, shortAddress, siteIcon, toast } from "../../lib/ui";

/**
 * Approval window. Opened by the service worker whenever a dApp needs the user
 * (connect, sign, send, switch chain). Closing the window rejects what is pending.
 *
 * Layout follows MetaMask's confirmations: a short summary first, and the technical
 * details (nonce, decoded data) only behind the Advanced details button.
 */
document.body.classList.add("window");
/** Shown as a tab (full-screen browser on macOS): keep the window's width, centred. */
if (new URLSearchParams(location.search).get("tab") === "1") document.body.classList.add("tab");
/** Shown inside the side panel (approval.html?panel=1) instead of its own window. */
const inPanel = new URLSearchParams(location.search).get("panel") === "1";
/** Done here: close the window, or take the side panel back to the wallet. */
const done = () => {
  if (inPanel) return location.assign(PANEL_WALLET_URL);
  // A tab (full-screen browser) is closed through the tabs API; window.close() can be ignored there.
  if (document.body.classList.contains("tab")) {
    void browser.tabs
      .getCurrent()
      .then((t) => (t?.id !== undefined ? browser.tabs.remove(t.id) : window.close()))
      .catch(() => window.close());
    return;
  }
  window.close();
};
const app = $("#app");

const ADVANCED_KEY = "piks.approval.advanced";
let advanced = readAdvanced();
let seq = 0;

interface TokenApproval {
  token: { address: string; symbol: string; decimals: number };
  spender: string;
  amount: string;
  unlimited: boolean;
  increase: boolean;
}

/** Site of the request on screen, so an "expired" message can name it. */
let shownOrigin: string | null = null;
/** True once the background restarted while a request was on screen (the request is gone). */
let lost = false;

async function render() {
  const my = ++seq;
  const [state, approvals] = await Promise.all([api.getState(), api.getPendingApprovals()]);
  if (my !== seq) return;
  if (!approvals.length) {
    if (lost && shownOrigin) return expired(shownOrigin);
    done();
    return;
  }
  shownOrigin = approvals[0]!.origin;
  lost = false; // a live request is on screen

  if (!state.unlocked) {
    app.innerHTML = `<div class="screen" data-scope>
      <div class="scroll">
        <div class="hero" style="padding-top:56px">
          <img class="logo" src="/brand/piks.png" alt="PIKS" />
          <h1>Unlock to continue</h1>
          <p><b>${esc(host(approvals[0]!.origin))}</b> is waiting for you${approvals.length > 1 ? ` (${approvals.length} requests)` : ""}.</p>
        </div>
        <div class="pad stack">
          ${
            state.passkeyUnlock
              ? `<button class="btn" id="unlock-passkey">${icon.fingerprint(20)} Unlock with ${biometricName}</button>
                 <div class="or-sep"><span>or use your password</span></div>`
              : ""
          }
          <label class="field"><span>Password</span><input class="input" id="pw" type="password" ${state.passkeyUnlock ? "" : "autofocus"} /></label>
          <div class="error" data-error></div>
          <button class="btn ${state.passkeyUnlock ? "secondary" : ""}" id="unlock">Unlock</button>
        </div>
      </div>
    </div>`;
    onClick(document.querySelector("#unlock"), async () => {
      await api.unlock($<HTMLInputElement>("#pw").value);
      await render();
    });
    enterTo(document.querySelector("#pw"), document.querySelector("#unlock"));
    onClick(document.querySelector("#unlock-passkey"), async () => {
      try {
        await unlockWithPasskey();
      } catch (e) {
        if (isPasskeyCancel(e)) return;
        throw e;
      }
      await render();
    });
    return;
  }

  const a = approvals[0]!;
  const [accounts, networks] = await Promise.all([api.getAccounts(), api.getNetworks()]);
  if (my !== seq) return;
  const network = networks.find((n) => n.chainId === state.chainId);
  const ctx: View = { a, accounts, network, decode: state.decodeContractCalls, queue: approvals.length };

  const view =
    a.type === "connect"
      ? connectView(ctx)
      : a.type === "sign_message" || a.type === "sign_typed_data"
        ? signView(ctx)
        : a.type === "send_transaction"
          ? txView(ctx)
          : otherView(ctx);

  app.innerHTML = `<div class="screen" data-scope>
    <div class="scroll"><div class="pad stack cf" style="padding-top:14px;padding-bottom:16px">
      ${view.html}
      <div class="error" data-error></div>
    </div></div>
    <div class="footer btn-row">
      <button class="btn secondary" id="reject">Cancel</button>
      <button class="btn" id="approve">${view.approveLabel}</button>
    </div>
  </div>`;

  view.bind?.(my);
  document.querySelectorAll<HTMLElement>("[data-copy-text]").forEach((el) =>
    el.addEventListener("click", () => {
      void navigator.clipboard.writeText(el.dataset.copyText!).then(() => toast("Copied"));
    }),
  );

  onClick(document.querySelector("#reject"), async () => {
    // Cancelling something that is already gone is fine: just close.
    await api.resolveApproval(a.id, { approved: false }).catch((e) => {
      if (!isGone(e)) throw e;
    });
    lost = false; // nothing left to report: close when the queue is empty
    await render();
  });
  onClick(document.querySelector("#approve"), async () => {
    try {
      await api.resolveApproval(a.id, { approved: true, data: view.collect?.() });
    } catch (e) {
      if (isGone(e)) return expired(a.origin);
      throw e;
    }
    lost = false;
    await render();
  });
}

const isGone = (e: unknown) => (e as { code?: unknown })?.code === "UNKNOWN_APPROVAL";

/** The request no longer exists (PIKS or the browser restarted): say so, with a button that works. */
function expired(origin: string) {
  seq++;
  app.innerHTML = `<div class="screen" data-scope>
    <div class="scroll"><div class="hero" style="padding-top:64px">
      ${siteIcon(origin, 56)}
      <h1 style="margin-top:16px">Request expired</h1>
      <p>This request from <b>${esc(host(origin))}</b> is no longer waiting. Nothing was signed or sent.<br />Go back to the site and try again.</p>
    </div></div>
    <div class="footer"><button class="btn" id="close-expired">${inPanel ? "Back to wallet" : "Close"}</button></div>
  </div>`;
  $("#close-expired").addEventListener("click", done);
}

/**
 * Keeps PIKS running while this window is open (see KEEPALIVE_PORT). If the port drops anyway,
 * the background restarted and the request on screen is gone: reconnect and show that.
 */
function keepAlive() {
  let port: Browser.runtime.Port;
  try {
    port = browser.runtime.connect({ name: KEEPALIVE_PORT });
  } catch {
    return; // extension reloaded: this window is stale
  }
  const timer = window.setInterval(() => {
    try {
      port.postMessage({ type: "ping" });
    } catch {
      /* disconnected: onDisconnect handles it */
    }
  }, KEEPALIVE_PING_MS);
  port.onDisconnect.addListener(() => {
    window.clearInterval(timer);
    lost = true;
    window.setTimeout(() => {
      keepAlive();
      void render();
    }, 500);
  });
}
const onLost = () => {
  lost = true;
  window.setTimeout(() => void render(), 500);
};
if (inPanel) linkPanel("approvals", { onLost });
else keepAlive();

interface View {
  a: Approval;
  accounts: Account[];
  network: NetworkConfig | undefined;
  decode: boolean;
  queue: number;
}

interface Screen {
  html: string;
  approveLabel: string;
  bind?: (my: number) => void;
  collect?: () => Record<string, unknown> | undefined;
}

// ---------------------------------------------------------------- shared pieces

function host(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

function readAdvanced(): boolean {
  try {
    return localStorage.getItem(ADVANCED_KEY) === "1";
  } catch {
    return false;
  }
}

function saveAdvanced(on: boolean) {
  try {
    localStorage.setItem(ADVANCED_KEY, on ? "1" : "0");
  } catch {
    /* per-viewer convenience only */
  }
}

/** Account that signs: avatar, name, wallet group; optional Advanced details toggle on the right. */
function accountHeader(v: View, address: string, withAdvanced: boolean): string {
  const acc = v.accounts.find((x) => x.address.toLowerCase() === String(address).toLowerCase());
  const group = !acc ? shortAddress(String(address)) : acc.type === "hd" ? `Wallet ${(acc.wallet ?? 0) + 1}` : "Imported";
  return `<div class="cf-account">
      <span class="cf-avatar">${avatar(String(address), 40, "square")}</span>
      <span class="grow"><div class="cf-acc-name ellipsis">${esc(acc?.name ?? shortAddress(String(address)))}</div><div class="muted ellipsis">${esc(group)}</div></span>
      ${v.queue > 1 ? `<span class="badge">1 of ${v.queue}</span>` : ""}
      ${
        withAdvanced
          ? `<button class="icon-btn cf-adv ${advanced ? "on" : ""}" id="advanced" title="Advanced details" aria-pressed="${advanced}">${slidersIcon()}</button>`
          : ""
      }
    </div>`;
}

function slidersIcon(): string {
  return `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/></svg>`;
}

/** Small "?" with a hover / tap tooltip. */
function tip(text: string): string {
  return `<span class="cf-tip" tabindex="0" data-tip="${esc(text)}">?</span>`;
}

function row(label: string, value: string, help?: string): string {
  return `<div class="cf-row"><span class="cf-label">${esc(label)}${help ? tip(help) : ""}</span><span class="cf-value">${value}</span></div>`;
}

function card(rows: string, extra = ""): string {
  return `<div class="cf-card ${extra}">${rows}</div>`;
}

function networkValue(v: View): string {
  return v.network ? `<span class="cf-net">${networkIcon(v.network, 20)}${esc(v.network.name)}</span>` : "Unknown";
}

function addressValue(address: string): string {
  return `<button class="cf-addr mono" data-copy-text="${esc(address)}" title="${esc(address)} (click to copy)">${esc(shortAddress(address))}</button>`;
}

function warnings(v: View): string {
  // A capped token approval is already explained by the Spending cap card; only "unlimited" stays a red alert.
  const approval = (v.a.params as { tokenApproval?: TokenApproval | null }).tokenApproval;
  if (approval && !approval.unlimited) return "";
  return ((v.a.params as { warnings?: string[] }).warnings ?? [])
    .map((w) => `<div class="notice bad">${icon.warn()}<span>${esc(w)}</span></div>`)
    .join("");
}

const REQUEST_FROM = "The site asking for your confirmation.";
const INTERACTING_WITH = "The contract this transaction calls.";

// ---------------------------------------------------------------- connect

function connectView(v: View): Screen {
  const chosen = new Set([v.accounts[0]?.address].filter(Boolean) as string[]);
  const label = () => {
    const list = v.accounts.filter((a) => chosen.has(a.address));
    if (list.length === 1) return { name: list[0]!.name, avatar: avatar(list[0]!.address, 40, "square") };
    return { name: `${list.length} accounts`, avatar: avatar(list[0]?.address ?? "0x0", 40, "square") };
  };
  const first = label();
  return {
    approveLabel: "Connect",
    html: `<div class="cf-site">
        ${siteIcon(v.a.origin, 56)}
        <h2>${esc(host(v.a.origin))}</h2>
        <p class="muted">Connect this website with PIKS</p>
      </div>
      <div class="cf-section">Account</div>
      <button class="cf-card cf-picker" id="pick-accounts">
        <span class="cf-avatar" id="pick-avatar">${first.avatar}</span>
        <span class="grow cf-acc-name ellipsis" id="pick-name">${esc(first.name)}</span>
        ${icon.chevronRight()}
      </button>
      <div class="cf-accounts hidden" id="account-list">
        ${v.accounts
          .map(
            (acc) => `<label class="check-row">
              <input type="checkbox" data-account value="${acc.address}" ${chosen.has(acc.address) ? "checked" : ""} />
              ${avatar(acc.address, 28)}
              <span class="grow"><div style="font-weight:600">${esc(acc.name)}</div><div class="muted small">${shortAddress(acc.address)}</div></span>
            </label>`,
          )
          .join("")}
      </div>
      <div class="cf-section">Permissions</div>
      <div class="cf-perms">
        <div><span class="ok">${icon.check(20)}</span>See addresses, balances, and activity</div>
        <div><span class="ok">${icon.check(20)}</span>Send requests for transactions</div>
        <div><span class="no">${icon.close(20)}</span>Cannot move funds without your permission</div>
      </div>`,
    bind: () => {
      $("#pick-accounts").addEventListener("click", () => {
        $("#account-list").classList.toggle("hidden");
        $("#pick-accounts").classList.toggle("open");
      });
      document.querySelectorAll<HTMLInputElement>("[data-account]").forEach((box) =>
        box.addEventListener("change", () => {
          if (box.checked) chosen.add(box.value);
          else chosen.delete(box.value);
          const l = label();
          $("#pick-name").textContent = chosen.size ? l.name : "No account selected";
          $("#pick-avatar").innerHTML = l.avatar;
        }),
      );
    },
    collect: () => {
      if (!chosen.size) throw new Error("Select at least one account");
      return { accounts: [...chosen] };
    },
  };
}

// ---------------------------------------------------------------- signatures

function signView(v: View): Screen {
  const p = v.a.params as Record<string, any>;
  const typed = v.a.type === "sign_typed_data";
  const message = typed ? typedTree(p.message) : `<div class="cf-message">${esc(p.display)}</div>`;
  const copyText = typed ? JSON.stringify(p.message, null, 2) : String(p.display ?? "");
  return {
    approveLabel: "Confirm",
    html: `${accountHeader(v, p.from, false)}
      <div class="cf-title"><h1>Signature request</h1><p class="muted">Review request details before you confirm.</p></div>
      ${warnings(v)}
      ${card(
        row("Network", networkValue(v)) +
          row("Request from", esc(host(v.a.origin)), REQUEST_FROM) +
          (typed && p.domain?.verifyingContract ? row("Interacting with", addressValue(p.domain.verifyingContract), INTERACTING_WITH) : ""),
      )}
      <div class="cf-card">
        <div class="cf-card-head"><span class="cf-label">Message</span><button class="icon-btn small-icon" data-copy-text="${esc(copyText)}" title="Copy">${icon.copy(18)}</button></div>
        ${typed && p.primaryType ? row("Primary type", esc(p.primaryType)) : ""}
        ${message}
      </div>`,
  };
}

/** EIP-712 message as label / value rows (nested objects indented), like MetaMask. */
function typedTree(value: unknown, depth = 0): string {
  if (!value || typeof value !== "object") return `<div class="cf-message">${esc(String(value ?? ""))}</div>`;
  return Object.entries(value as Record<string, unknown>)
    .map(([k, val]) =>
      val && typeof val === "object"
        ? `<div class="cf-tree-key" style="padding-left:${depth * 14}px">${esc(titleCase(k))}:</div>${typedTree(val, depth + 1)}`
        : `<div class="cf-row" style="padding-left:${depth * 14}px"><span class="cf-label">${esc(titleCase(k))}</span><span class="cf-value mono">${esc(String(val))}</span></div>`,
    )
    .join("");
}

// ---------------------------------------------------------------- transactions

function txView(v: View): Screen {
  const p = v.a.params as Record<string, any>;
  const symbol = v.network?.nativeSymbol ?? "ETH";
  const decimals = v.network?.nativeDecimals ?? 18;
  const approval = p.tokenApproval as TokenApproval | null;
  const data = typeof p.data === "string" ? p.data : "0x";
  const fee = p.fee as { maxFeeFormatted?: string; estimatedFeeFormatted?: string } | null;

  let value = 0n;
  try {
    value = BigInt(p.value ?? "0");
  } catch {
    /* 0 */
  }
  const coin = (raw: string | undefined) => (raw ? `${formatAmount(raw, 6)} ${esc(symbol)}` : "Unknown");

  let title = "Transaction request";
  let subtitle = "";
  let summary = "";
  if (approval) {
    const amount = approval.unlimited ? "Unlimited" : exactAmount(formatUnits(BigInt(approval.amount), approval.token.decimals));
    const revoke = !approval.unlimited && BigInt(approval.amount) === 0n;
    title = revoke ? "Remove permission" : "Spending cap request";
    subtitle = revoke ? "This site wants to remove permission to withdraw your tokens" : "This site wants permission to withdraw your tokens";
    summary = revoke
      ? card(row("Spender", addressValue(approval.spender), "The address that will no longer be able to spend your tokens."))
      : `${card(
          `<div class="cf-label">Estimated changes ${tip("What happens if you confirm. This is a permission, not a transfer.")}</div>
           <p class="cf-estimate">You're giving someone else permission to ${approval.increase ? "spend this much more" : "spend this amount"} from your account.</p>
           ${row(
             approval.increase ? "Increase cap by" : "Spending cap",
             `<span class="cf-pill">${esc(amount)}</span> ${esc(approval.token.symbol)}`,
           )}`,
        )}
        ${card(row("Spender", addressValue(approval.spender), "The address that will be allowed to spend your tokens."))}`;
  } else if (value > 0n) {
    summary = card(
      `<div class="cf-label">Estimated changes ${tip("What leaves your account if you confirm.")}</div>
       ${row("You send", `<b>${esc(formatAmount(formatUnits(value, decimals), 8))} ${esc(symbol)}</b>`)}`,
    );
  }

  const details = card(
    row("Network", networkValue(v)) +
      row("Request from", esc(host(v.a.origin)), REQUEST_FROM) +
      row("Interacting with", p.to ? addressValue(p.to) : "New contract", INTERACTING_WITH),
  );

  const feeCard = card(
    row("Network fee", coin(fee?.estimatedFeeFormatted ?? fee?.maxFeeFormatted), "What this transaction will most likely cost at current gas prices.") +
      `<div class="cf-adv-only">${row("Max fee", coin(fee?.maxFeeFormatted), "The most you will pay. Unused gas is not charged.")}</div>`,
  );

  const advancedCards = `<div class="cf-adv-only stack">
      ${p.nonce != null ? card(row("Nonce", esc(String(p.nonce)), "The number of this transaction from your account. Transactions are processed in nonce order.")) : ""}
      ${
        data !== "0x"
          ? `<div class="cf-card">
              <div class="cf-card-head"><span class="cf-label">Data</span><button class="icon-btn small-icon" data-copy-text="${esc(data)}" title="Copy raw data">${icon.copy(18)}</button></div>
              <div id="decoded">${v.decode ? `<div class="muted small row" style="gap:8px"><span class="spinner"></span>Looking up the function…</div>` : rawData(data)}</div>
            </div>`
          : ""
      }
    </div>`;

  return {
    approveLabel: "Confirm",
    html: `${accountHeader(v, p.from, true)}
      <div class="cf-title"><h1>${title}</h1>${subtitle ? `<p class="muted">${subtitle}</p>` : ""}</div>
      ${warnings(v)}
      ${p.estimateError ? `<div class="notice bad">${icon.warn()}<span>${esc(p.estimateError)}</span></div>` : ""}
      ${summary}
      ${details}
      ${feeCard}
      ${advancedCards}`,
    bind: (my) => {
      const root = document.querySelector<HTMLElement>(".cf")!;
      root.classList.toggle("show-advanced", advanced);
      $("#advanced").addEventListener("click", () => {
        advanced = !advanced;
        saveAdvanced(advanced);
        root.classList.toggle("show-advanced", advanced);
        $("#advanced").classList.toggle("on", advanced);
        $("#advanced").setAttribute("aria-pressed", String(advanced));
      });
      if (data === "0x" || !v.decode) return;
      void api
        .decodeTransaction(v.a.id)
        .catch(() => null)
        .then((decoded) => {
          const box = document.querySelector<HTMLElement>("#decoded");
          if (my !== seq || !box) return;
          box.innerHTML = decoded ? decodedRows(decoded) : rawData(data);
        });
    },
  };
}

function rawData(data: string): string {
  return `<pre class="data cf-raw">${esc(data)}</pre>`;
}

/** Function + inputs, MetaMask style: readable labels, "?" for the developer's description, long values shortened. */
function decodedRows(d: DecodedCall): string {
  const params = (list: DecodedParam[], depth: number): string =>
    list
      .map(
        (p) =>
          `<div class="cf-row" style="padding-left:${12 + depth * 12}px">
            <span class="cf-label">${esc(titleCase(p.name))}${p.description ? tip(p.description) : ""}</span>
            <span class="cf-value mono" title="${esc(p.value)}">${esc(p.type === "address" ? shortAddress(p.value) : shorten(p.value))}</span>
          </div>${p.children ? params(p.children, depth + 1) : ""}`,
      )
      .join("");
  const fnHelp =
    d.source === "sourcify"
      ? (d.description ?? "Decoded with the contract's verified source code (Sourcify).")
      : "Function name from 4byte.directory. The contract is not verified, so the name could be wrong.";
  return row("Function", esc(d.name), fnHelp) + params(d.params, 0);
}

/** "usdtAmount" -> "Usdt Amount", "minACFToStake" -> "Min ACF To Stake", "Param #1" unchanged. */
function titleCase(name: string): string {
  const spaced = name
    .replace(/_/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Long numbers / hex: first 5 … last 5 (full value in the tooltip). */
function shorten(value: string): string {
  return value.length > 16 ? `${value.slice(0, 5)}…${value.slice(-5)}` : value;
}

// ---------------------------------------------------------------- other requests

function otherView(v: View): Screen {
  const p = v.a.params as Record<string, any>;
  const origin = row("Request from", esc(host(v.a.origin)), REQUEST_FROM);
  switch (v.a.type) {
    case "switch_chain":
      return {
        approveLabel: "Switch network",
        html: `<div class="cf-title"><h1>Switch network</h1><p class="muted">This changes the network for every site and for the wallet.</p></div>
          ${card(origin + row("Switch to", `<span class="cf-net">${networkIcon({ chainId: Number(p.chainId), name: String(p.name) }, 20)}${esc(p.name)}</span>`) + row("Chain ID", esc(p.chainId)))}`,
      };
    case "add_chain":
      return {
        approveLabel: "Approve",
        html: `<div class="cf-title"><h1>Add network</h1><p class="muted">This site wants to add a network to PIKS.</p></div>
          <div class="notice">${icon.warn()}<span>Only add networks you trust. The RPC provider can see your addresses and activity.</span></div>
          ${card(
            origin +
              row("Network", esc(p.name)) +
              row("Chain ID", esc(p.chainId)) +
              row("Currency", esc(p.nativeSymbol)) +
              row("RPC URL", `<span class="mono">${esc((p.rpcUrls ?? [])[0] ?? "")}</span>`) +
              (p.explorerUrl ? row("Explorer", `<span class="mono">${esc(p.explorerUrl)}</span>`) : ""),
          )}`,
      };
    default:
      return {
        approveLabel: "Add token",
        html: `<div class="cf-title"><h1>Add suggested token</h1><p class="muted">Details come from the token contract, not from the site.</p></div>
          ${card(origin + row("Token", `${esc(p.name)} (${esc(p.symbol)})`) + row("Decimals", esc(p.decimals)) + row("Contract", addressValue(p.address)))}`,
      };
  }
}

onWalletEvent((e) => {
  if (e.type === "approvalsChanged" || e.type === "approvalRequested" || e.type === "stateChanged") void render();
});
void render();

/** A spending cap is shown exactly (grouped, every decimal): it's what the site may take. */
function exactAmount(value: string): string {
  const [int = "0", frac = ""] = value.split(".");
  const cut = frac.replace(/0+$/, "");
  return `${int.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${cut ? `.${cut}` : ""}`;
}
