import { verifyMessage, verifyTypedData } from "ethers";
import { describe, expect, test } from "vitest";
import { AcfWallet, memoryPlatform, type WalletEvent } from "../../src";
import { FAST_KDF, PASSWORD, TEST_ACCOUNTS, TEST_MNEMONIC } from "../helpers/fixtures";

const ORIGIN = "https://app.example.com";

async function setup() {
  const w = await AcfWallet.create(memoryPlatform(), { pbkdf2Iterations: FAST_KDF, defaultChainId: 31337 });
  await w.importWallet(TEST_MNEMONIC, PASSWORD);
  await w.addAccount();
  const events: WalletEvent[] = [];
  w.on((e) => events.push(e));
  return { w, events };
}

/** Waits for the next approval and resolves it, like the approval window would. */
async function decide(w: AcfWallet, approved: boolean, data?: Record<string, unknown>) {
  for (let i = 0; i < 50; i++) {
    const [first] = await w.getPendingApprovals();
    if (first) {
      await w.resolveApproval(first.id, { approved, data });
      return first;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("no approval appeared");
}

describe("EIP-1193 provider", () => {
  test("basic chain info without connecting", async () => {
    const { w } = await setup();
    expect(await w.request(ORIGIN, { method: "eth_chainId" })).toBe("0x7a69");
    expect(await w.request(ORIGIN, { method: "net_version" })).toBe("31337");
    expect(await w.request(ORIGIN, { method: "eth_accounts" })).toEqual([]);
  });

  test("connect: approval grants chosen accounts and emits accountsChanged", async () => {
    const { w, events } = await setup();
    const pending = w.request(ORIGIN, { method: "eth_requestAccounts" });
    const approval = await decide(w, true, { accounts: [TEST_ACCOUNTS[1]] });
    expect(approval).toMatchObject({ type: "connect", origin: ORIGIN });
    expect(await pending).toEqual([TEST_ACCOUNTS[1]]);
    expect(await w.request(ORIGIN, { method: "eth_accounts" })).toEqual([TEST_ACCOUNTS[1]]);
    expect(events).toContainEqual({ type: "accountsChanged", origin: ORIGIN, accounts: [TEST_ACCOUNTS[1]] });
    // already connected: no second prompt
    expect(await w.request(ORIGIN, { method: "eth_requestAccounts" })).toEqual([TEST_ACCOUNTS[1]]);
  });

  test("connect rejected -> 4001", async () => {
    const { w } = await setup();
    const pending = w.request(ORIGIN, { method: "eth_requestAccounts" });
    await decide(w, false);
    await expect(pending).rejects.toMatchObject({ code: 4001 });
  });

  test("accounts are hidden while locked and from other sites", async () => {
    const { w } = await setup();
    const p = w.request(ORIGIN, { method: "eth_requestAccounts" });
    await decide(w, true);
    await p;
    expect(await w.request("https://other.example", { method: "eth_accounts" })).toEqual([]);
    await w.lock();
    expect(await w.request(ORIGIN, { method: "eth_accounts" })).toEqual([]);
  });

  test("personal_sign needs permission, then approval", async () => {
    const { w } = await setup();
    await expect(
      w.request(ORIGIN, { method: "personal_sign", params: ["0x68656c6c6f", TEST_ACCOUNTS[0]] }),
    ).rejects.toMatchObject({ code: 4100 });

    const c = w.request(ORIGIN, { method: "eth_requestAccounts" });
    await decide(w, true);
    await c;

    const sigP = w.request(ORIGIN, { method: "personal_sign", params: ["0x68656c6c6f", TEST_ACCOUNTS[0]] });
    const approval = await decide(w, true);
    expect(approval.params).toMatchObject({ display: "hello" });
    expect(verifyMessage("hello", (await sigP) as string)).toBe(TEST_ACCOUNTS[0]);
  });

  test("eth_signTypedData_v4 checks the domain chain and verifies", async () => {
    const { w } = await setup();
    const c = w.request(ORIGIN, { method: "eth_requestAccounts" });
    await decide(w, true);
    await c;
    const domain = { name: "ACF", version: "1", chainId: 31337 };
    const types = { Ping: [{ name: "n", type: "uint256" }] };
    const json = JSON.stringify({ domain, types: { EIP712Domain: [], ...types }, primaryType: "Ping", message: { n: 7 } });

    const p = w.request(ORIGIN, { method: "eth_signTypedData_v4", params: [TEST_ACCOUNTS[0], json] });
    await decide(w, true);
    expect(verifyTypedData(domain, types, { n: 7 }, (await p) as string)).toBe(TEST_ACCOUNTS[0]);

    const wrongChain = JSON.stringify({ domain: { ...domain, chainId: 1 }, types, message: { n: 7 } });
    await expect(
      w.request(ORIGIN, { method: "eth_signTypedData_v4", params: [TEST_ACCOUNTS[0], wrongChain] }),
    ).rejects.toMatchObject({ code: -32602 });
  });

  test("blind eth_sign is refused", async () => {
    const { w } = await setup();
    await expect(w.request(ORIGIN, { method: "eth_sign", params: [TEST_ACCOUNTS[0], "0x00"] })).rejects.toMatchObject({ code: 4200 });
  });

  test("switch chain: unknown -> 4902, known -> approval + chainChanged", async () => {
    const { w, events } = await setup();
    await expect(
      w.request(ORIGIN, { method: "wallet_switchEthereumChain", params: [{ chainId: "0x999999" }] }),
    ).rejects.toMatchObject({ code: 4902 });
    const p = w.request(ORIGIN, { method: "wallet_switchEthereumChain", params: [{ chainId: "0xaa36a7" }] });
    await decide(w, true);
    expect(await p).toBeNull();
    expect(await w.request(ORIGIN, { method: "eth_chainId" })).toBe("0xaa36a7");
    expect(events).toContainEqual({ type: "chainChanged", chainId: "0xaa36a7" });
  });

  test("unknown methods -> 4200", async () => {
    const { w } = await setup();
    await expect(w.request(ORIGIN, { method: "eth_mine" })).rejects.toMatchObject({ code: 4200 });
  });

  test("cannot approve while locked", async () => {
    const { w } = await setup();
    const p = w.request(ORIGIN, { method: "eth_requestAccounts" });
    p.catch(() => {});
    await w.lock();
    const [approval] = await w.getPendingApprovals();
    await expect(w.resolveApproval(approval!.id, { approved: true })).rejects.toMatchObject({ code: "LOCKED" });
  });
});

describe("trusted Alance Finance origins", () => {
  test("only the exact https origins skip the scam warnings", async () => {
    const { trustedOrigin, txWarnings } = await import("../../src/rpc/rpc-handler");
    for (const o of ["https://alancefinance.com", "https://www.alancefinance.com", "https://dev.alancefinance.com"]) expect(trustedOrigin(o)).toBe(true);
    for (const o of [
      "http://dev.alancefinance.com",
      "https://evil.alancefinance.com",
      "https://alancefinance.com.evil.io",
      "https://alancefinance.co",
      "https://dev.alancefinance.com:8443",
    ])
      expect(trustedOrigin(o)).toBe(false);
    // the warnings themselves still exist for every other site
    expect(txWarnings("0x095ea7b3" + "00".repeat(12) + "11".repeat(20) + "ff".repeat(32))[0]).toMatch(/Unlimited token approval/);
  });
});
