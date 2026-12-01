import type { Account, Approval } from "@acf/core";
import { formatUnits } from "ethers";
import "../../lib/theme.css";
import { api, onWalletEvent } from "../../lib/api-client";
import { $, esc } from "../../lib/dom";
import { biometricName, isPasskeyCancel, unlockWithPasskey } from "../../lib/passkey-client";
import { avatar, enterTo, formatAmount, icon, onClick, shortAddress, siteIcon } from "../../lib/ui";

/**
 * Approval window. Opened by the service worker whenever a dApp needs the user
 * (connect, sign, send, switch chain). Closing the window rejects what is pending.
 */
document.body.classList.add("window");
const app = $("#app");

const TITLES: Record<Approval["type"], string> = {
  connect: "Connect with PIKS",
  sign_message: "Signature request",
  sign_typed_data: "Signature request",
  send_transaction: "Confirm transaction",
  switch_chain: "Switch network",
  add_chain: "Add network",
  watch_asset: "Add suggested token",
};

let seq = 0;

async function render() {
  const my = ++seq;
  const [state, approvals] = await Promise.all([api.getState(), api.getPendingApprovals()]);
  if (my !== seq) return;
  if (!approvals.length) {
    window.close();
    return;
  }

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
  const approveLabel = a.type === "connect" ? "Connect" : a.type.startsWith("sign") ? "Sign" : "Confirm";

  app.innerHTML = `<div class="screen" data-scope>
    <div class="titlebar">
      <span class="icon-btn placeholder" aria-hidden="true"></span>
      <h1>${esc(TITLES[a.type])}</h1>
      ${approvals.length > 1 ? `<span class="badge">1 of ${approvals.length}</span>` : `<span class="icon-btn placeholder" aria-hidden="true"></span>`}
    </div>
    <div class="scroll"><div class="pad stack" style="padding-top:16px;padding-bottom:16px">
      <div class="origin-card" id="origin">
        ${siteIcon(a.origin)}
        <span class="grow"><div style="font-weight:600" class="ellipsis">${esc(host(a.origin))}</div><div class="muted small ellipsis">${esc(a.origin)}</div></span>
        ${network ? `<span class="badge">${esc(network.name)}</span>` : ""}
      </div>
      ${((a.params as { warnings?: string[] }).warnings ?? [])
        .map((w) => `<div class="notice bad">${icon.warn()}<span>${esc(w)}</span></div>`)
        .join("")}
      ${body(a, accounts, network?.nativeSymbol ?? "ETH", network?.nativeDecimals ?? 18)}
      <div class="error" data-error></div>
    </div></div>
    <div class="footer btn-row">
      <button class="btn secondary" id="reject">${a.type === "connect" ? "Cancel" : "Reject"}</button>
      <button class="btn" id="approve">${approveLabel}</button>
    </div>
  </div>`;

  onClick(document.querySelector("#reject"), async () => {
    await api.resolveApproval(a.id, { approved: false });
    await render();
  });
  onClick(document.querySelector("#approve"), async () => {
    let data: Record<string, unknown> | undefined;
    if (a.type === "connect") {
      const chosen = [...document.querySelectorAll<HTMLInputElement>("[data-account]:checked")].map((el) => el.value);
      if (!chosen.length) throw new Error("Select at least one account");
      data = { accounts: chosen };
    }
    await api.resolveApproval(a.id, { approved: true, data });
    await render();
  });
}

function host(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

function accountLine(address: string, accounts: Account[]): string {
  const acc = accounts.find((x) => x.address.toLowerCase() === String(address).toLowerCase());
  return `<span class="row" style="justify-content:flex-end;gap:6px">${avatar(String(address), 18)}${esc(acc?.name ?? shortAddress(String(address)))}</span>`;
}

function body(a: Approval, accounts: Account[], nativeSymbol: string, nativeDecimals: number): string {
  const p = a.params as Record<string, any>;
  switch (a.type) {
    case "connect":
      return `<p class="muted" style="margin:0">Choose the accounts this site can see. It can request approvals, but cannot move funds without your confirmation.</p>
        ${accounts
          .map(
            (acc, i) => `<label class="check-row">
              <input type="checkbox" data-account value="${acc.address}" ${i === 0 ? "checked" : ""} />
              ${avatar(acc.address, 28)}
              <span class="grow"><div style="font-weight:600">${esc(acc.name)}</div><div class="muted small">${shortAddress(acc.address)}</div></span>
            </label>`,
          )
          .join("")}`;

    case "sign_message":
      return `<div class="kv"><div><span>Account</span>${accountLine(p.from, accounts)}</div></div>
        <div class="field"><span>Message</span><pre class="data">${esc(p.display)}</pre></div>
        <p class="muted small" style="margin:0">Only sign messages from sites you trust.</p>`;

    case "sign_typed_data":
      return `<div class="kv">
          <div><span>Account</span>${accountLine(p.from, accounts)}</div>
          ${p.primaryType ? `<div><span>Type</span><span>${esc(p.primaryType)}</span></div>` : ""}
          ${p.domain?.name ? `<div><span>Contract</span><span>${esc(p.domain.name)}</span></div>` : ""}
          ${p.domain?.verifyingContract ? `<div><span>Verifying contract</span><span class="mono">${esc(shortAddress(p.domain.verifyingContract))}</span></div>` : ""}
        </div>
        <div class="field"><span>Message</span><pre class="data">${esc(JSON.stringify(p.message, null, 2))}</pre></div>`;

    case "send_transaction": {
      const fee = p.fee as { maxFeeFormatted?: string } | null;
      let value = "0";
      try {
        value = formatAmount(formatUnits(BigInt(p.value ?? "0"), nativeDecimals), 8);
      } catch {
        /* keep 0 */
      }
      return `<div class="center" style="padding:4px 0">
          <div class="muted small">Amount</div>
          <div style="font-size:30px;font-weight:700">${esc(value)} ${esc(nativeSymbol)}</div>
        </div>
        ${p.estimateError ? `<div class="notice bad">${icon.warn()}<span>${esc(p.estimateError)}</span></div>` : ""}
        <div class="kv">
          <div><span>From</span>${accountLine(p.from, accounts)}</div>
          <div><span>To</span><span class="mono">${esc(p.to ?? "New contract")}</span></div>
          <div><span>Max network fee</span><span>${esc(fee?.maxFeeFormatted ? `${formatAmount(fee.maxFeeFormatted, 6)} ${nativeSymbol}` : "Unknown")}</span></div>
        </div>
        ${p.data && p.data !== "0x" ? `<div class="field"><span>Data</span><pre class="data">${esc(p.data)}</pre></div>` : ""}`;
    }

    case "switch_chain":
      return `<div class="kv"><div><span>Switch to</span><span>${esc(p.name)}</span></div><div><span>Chain ID</span><span>${esc(p.chainId)}</span></div></div>
        <p class="muted small" style="margin:0">This changes the network for every site and for the wallet.</p>`;

    case "add_chain":
      return `<div class="notice">${icon.warn()}<span>Only add networks you trust. The RPC provider can see your addresses and activity.</span></div>
        <div class="kv">
          <div><span>Network</span><span>${esc(p.name)}</span></div>
          <div><span>Chain ID</span><span>${esc(p.chainId)}</span></div>
          <div><span>Currency</span><span>${esc(p.nativeSymbol)}</span></div>
          <div><span>RPC URL</span><span class="mono">${esc((p.rpcUrls ?? [])[0] ?? "")}</span></div>
          ${p.explorerUrl ? `<div><span>Explorer</span><span class="mono">${esc(p.explorerUrl)}</span></div>` : ""}
        </div>`;

    case "watch_asset":
      return `<div class="kv">
          <div><span>Token</span><span>${esc(p.name)} (${esc(p.symbol)})</span></div>
          <div><span>Decimals</span><span>${esc(p.decimals)}</span></div>
          <div><span>Contract</span><span class="mono">${esc(p.address)}</span></div>
        </div>
        <p class="muted small" style="margin:0">Details come from the token contract, not from the site.</p>`;
  }
}

onWalletEvent((e) => {
  if (e.type === "approvalsChanged" || e.type === "approvalRequested" || e.type === "stateChanged") void render();
});
void render();
