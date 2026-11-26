import { Interface, MaxUint256, hexlify, toUtf8Bytes } from "ethers";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AcfWallet, MemoryStorage, memoryPlatform, sanitizeLabel, txWarnings, typedDataWarnings } from "../../src";
import { TransactionController } from "../../src/tx/transaction-controller";
import { FAST_KDF, PASSWORD, TEST_ACCOUNTS, TEST_MNEMONIC } from "../helpers/fixtures";

/**
 * Regression tests for the security review: each test is an attack a malicious site,
 * token, network, API or local user could try.
 */
const EVIL = "https://evil.example";
const SPENDER = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";

async function connected() {
  const w = await AcfWallet.create(memoryPlatform(), { pbkdf2Iterations: FAST_KDF, defaultChainId: 31337 });
  await w.importWallet(TEST_MNEMONIC, PASSWORD);
  await w.permissions.grant(EVIL, [TEST_ACCOUNTS[0]!]);
  return w;
}

async function nextApproval(w: AcfWallet) {
  for (let i = 0; i < 100; i++) {
    const [a] = await w.getPendingApprovals();
    if (a) return a;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("no approval");
}

afterEach(() => vi.useRealTimers());

describe("approval flooding", () => {
  test("a site gets one pending connect request; the rest are refused immediately", async () => {
    const w = await AcfWallet.create(memoryPlatform(), { pbkdf2Iterations: FAST_KDF });
    await w.importWallet(TEST_MNEMONIC, PASSWORD);
    const results = await Promise.allSettled(Array.from({ length: 200 }, () => w.request(EVIL, { method: "eth_requestAccounts" }).catch((e) => Promise.reject(e))).slice(1));
    expect((await w.getPendingApprovals()).length).toBe(1);
    expect(results.every((r) => r.status === "rejected" && (r.reason as { code: number }).code === -32002)).toBe(true);
  });

  test("at most 3 pending requests per site; other sites are not affected", async () => {
    const w = await connected();
    for (let i = 0; i < 3; i++) void w.request(EVIL, { method: "personal_sign", params: ["0x01", TEST_ACCOUNTS[0]] }).catch(() => {});
    await new Promise((r) => setTimeout(r, 20));
    await expect(w.request(EVIL, { method: "personal_sign", params: ["0x01", TEST_ACCOUNTS[0]] })).rejects.toMatchObject({ code: -32002 });
    expect((await w.getPendingApprovals()).length).toBe(3);
    await w.permissions.grant("https://good.example", [TEST_ACCOUNTS[0]!]);
    void w.request("https://good.example", { method: "personal_sign", params: ["0x01", TEST_ACCOUNTS[0]] }).catch(() => {});
    await new Promise((r) => setTimeout(r, 20));
    expect((await w.getPendingApprovals()).length).toBe(4);
  });
});

describe("deceptive content", () => {
  test("personal_sign with a right-to-left override is shown as raw hex with a warning", async () => {
    const w = await connected();
    const msg = hexlify(toUtf8Bytes("Login to app‮txt.exe"));
    void w.request(EVIL, { method: "personal_sign", params: [msg, TEST_ACCOUNTS[0]] }).catch(() => {});
    const a = await nextApproval(w);
    expect(a.params.display).toBe(msg);
    expect((a.params.warnings as string[])[0]).toMatch(/hidden or direction-changing/);
    await w.resolveApproval(a.id, { approved: false });
  });

  test("plain text messages are shown as text without warnings", async () => {
    const w = await connected();
    void w.request(EVIL, { method: "personal_sign", params: [hexlify(toUtf8Bytes("Sign in to Example\nNonce: 42")), TEST_ACCOUNTS[0]] }).catch(() => {});
    const a = await nextApproval(w);
    expect(a.params.display).toBe("Sign in to Example\nNonce: 42");
    expect(a.params.warnings).toEqual([]);
  });

  test("labels lose control, zero-width and bidi characters and are length-limited", () => {
    expect(sanitizeLabel("US​DT‮", 11)).toBe("USDT");
    expect(sanitizeLabel("  a\n\tb  ", 64)).toBe("a b");
    expect(sanitizeLabel("x".repeat(500), 64)).toHaveLength(64);
  });
});

describe("malicious networks (wallet_addEthereumChain)", () => {
  test("rejects absurd decimals and missing https RPCs", async () => {
    const w = await connected();
    const base = { chainId: "0xa4b1", rpcUrls: ["https://rpc.example"], nativeCurrency: { symbol: "ETH", decimals: 18 } };
    await expect(w.request(EVIL, { method: "wallet_addEthereumChain", params: [{ ...base, nativeCurrency: { symbol: "ETH", decimals: 1000 } }] })).rejects.toMatchObject({ code: -32602 });
    await expect(w.request(EVIL, { method: "wallet_addEthereumChain", params: [{ ...base, rpcUrls: ["http://insecure.example", "javascript:alert(1)"] }] })).rejects.toMatchObject({ code: -32602 });
  });

  test("cleans the name, drops non-https explorer links", async () => {
    const w = await connected();
    void w
      .request(EVIL, {
        method: "wallet_addEthereumChain",
        params: [{ chainId: "0xa4b1", chainName: "Arbi‮trum<img>", rpcUrls: ["https://rpc.example"], nativeCurrency: { symbol: "E​TH", decimals: 18 }, blockExplorerUrls: ["javascript:alert(1)//", "https://arbiscan.io"] }],
      })
      .catch(() => {});
    const a = await nextApproval(w);
    expect(a.params).toMatchObject({ name: "Arbitrum<img>", nativeSymbol: "ETH", explorerUrl: "https://arbiscan.io" });
    await w.resolveApproval(a.id, { approved: false });
  });
});

describe("drainer warnings", () => {
  const erc20 = new Interface(["function approve(address,uint256)", "function setApprovalForAll(address,bool)"]);

  test("unlimited approve, limited approve, setApprovalForAll", () => {
    expect(txWarnings(erc20.encodeFunctionData("approve", [SPENDER, MaxUint256]))[0]).toMatch(/^Unlimited token approval: 0x90F7…b906/);
    expect(txWarnings(erc20.encodeFunctionData("approve", [SPENDER, 1000n]))[0]).toMatch(/^Token approval/);
    expect(txWarnings(erc20.encodeFunctionData("approve", [SPENDER, 0n]))).toEqual([]);
    expect(txWarnings(erc20.encodeFunctionData("setApprovalForAll", [SPENDER, true]))[0]).toMatch(/ALL your NFTs/);
    expect(txWarnings("0x")).toEqual([]);
    expect(txWarnings("0x095ea7b3deadbeef")).toEqual([]); // malformed: no crash
  });

  test("permit signatures warn and name the spender", () => {
    expect(typedDataWarnings("Permit", { spender: SPENDER })[0]).toMatch(/token permit: signing lets 0x90F7…b906/);
    expect(typedDataWarnings("PermitSingle", {})[0]).toMatch(/the requester/);
    expect(typedDataWarnings("Mail", {})).toEqual([]);
  });

  test("the approval request carries the warning", async () => {
    const w = await connected();
    const data = new Interface(["function approve(address,uint256)"]).encodeFunctionData("approve", [SPENDER, MaxUint256]);
    void w.request(EVIL, { method: "eth_sendTransaction", params: [{ from: TEST_ACCOUNTS[0], to: SPENDER, data, gas: "0x10000" }] }).catch(() => {});
    const a = await nextApproval(w);
    expect((a.params.warnings as string[])[0]).toMatch(/Unlimited token approval/);
  });
});

describe("dApp-chosen nonce", () => {
  test("is ignored, so a site cannot replace one of the user's pending transactions", () => {
    const tx = new TransactionController({} as never, {} as never, {} as never).fromDappParams(
      { from: TEST_ACCOUNTS[0]!, to: SPENDER, value: "0x1", nonce: "0x5" },
      1,
    );
    expect(tx.nonce).toBeUndefined();
  });
});

describe("password guessing", () => {
  test("after 5 wrong passwords even the right one must wait; waiting resets it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const w = await AcfWallet.create({ persistent: new MemoryStorage(), session: new MemoryStorage() }, { pbkdf2Iterations: FAST_KDF });
    await w.importWallet(TEST_MNEMONIC, PASSWORD);
    await w.lock();
    for (let i = 0; i < 5; i++) await expect(w.unlock("wrong-password")).rejects.toMatchObject({ code: "WRONG_PASSWORD" });
    await expect(w.unlock(PASSWORD)).rejects.toMatchObject({ code: "TOO_MANY_ATTEMPTS" });
    await expect(w.revealPhrase(PASSWORD)).rejects.toMatchObject({ code: "TOO_MANY_ATTEMPTS" }); // every password check is covered
    vi.setSystemTime(Date.now() + 31_000);
    await w.unlock(PASSWORD);
    expect((await w.getState()).unlocked).toBe(true);
    await w.lock();
    await expect(w.unlock("wrong-password")).rejects.toMatchObject({ code: "WRONG_PASSWORD" }); // counter was reset
  });
});

describe("Bitcoin fee sanity", () => {
  test("an absurd fee rate from the API is refused", async () => {
    const w = await AcfWallet.create(memoryPlatform(), { pbkdf2Iterations: FAST_KDF, btcFetch: async () => ({ ok: true, status: 200, text: async () => "[]" }) });
    await w.importWallet(TEST_MNEMONIC, PASSWORD);
    await expect(w.estimateBtcSend({ to: "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu", amount: "0.001", feeRate: 50_000 })).rejects.toThrow(/looks wrong/);
  });
});

