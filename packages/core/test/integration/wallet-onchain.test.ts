import { Interface, JsonRpcProvider, NonceManager, Wallet, parseEther, parseUnits } from "ethers";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { AcfWallet, LogsHistorySource, memoryPlatform, type NetworkConfig } from "../../src";
import { deployMockErc20 } from "../helpers/contracts";
import { FAST_KDF, PASSWORD, TEST_MNEMONIC, TEST_PRIVATE_KEYS } from "../helpers/fixtures";

/**
 * End-to-end against a real local chain: the wallet signs in @acf/core and broadcasts
 * through ethers, exactly as it will inside the extension.
 */
const RPC = () => process.env.CHAIN_RPC_URL!;
const ORIGIN = "https://dapp.local";

let provider: JsonRpcProvider;
let funder: NonceManager;
let wallet: AcfWallet;
let me: string;
let usdt: string;
const recipient = Wallet.createRandom().address;

/** Polls for the receipt (automining local chains produce no further blocks to wait on). */
async function mined(hash: string) {
  for (let i = 0; i < 100; i++) {
    const r = await provider.getTransactionReceipt(hash);
    if (r) return r;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error(`not mined: ${hash}`);
}

async function approveNext(w: AcfWallet, data?: Record<string, unknown>) {
  for (let i = 0; i < 200; i++) {
    const [a] = await w.getPendingApprovals();
    if (a) return w.resolveApproval(a.id, { approved: true, data });
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("no approval");
}

beforeAll(async () => {
  provider = new JsonRpcProvider(RPC(), 31337, { staticNetwork: true, cacheTimeout: -1 });
  funder = new NonceManager(new Wallet(TEST_PRIVATE_KEYS[1]!, provider)); // account #1 funds the test wallet

  const local: NetworkConfig = { chainId: 31337, name: "Local", rpcUrls: [RPC()], nativeSymbol: "ETH", nativeDecimals: 18, testnet: true };
  wallet = await AcfWallet.create(memoryPlatform(), {
    pbkdf2Iterations: FAST_KDF,
    networks: [local],
    defaultChainId: 31337,
    historySource: new LogsHistorySource(),
  });
  // A fresh random phrase so tests never depend on pre-funded keys inside the wallet.
  await wallet.createWallet(PASSWORD);
  me = (await wallet.getState()).selectedAddress!;

  await (await funder.sendTransaction({ to: me, value: parseEther("5") })).wait();
  const token = await deployMockErc20(funder, "Tether USD", "USDT", 6, parseUnits("1000000", 6));
  usdt = await token.getAddress();
  await (await (token as unknown as { transfer: (to: string, v: bigint) => Promise<{ wait: () => Promise<unknown> }> }).transfer(me, parseUnits("500", 6))).wait();
});

afterAll(() => provider?.destroy());

describe("on-chain", () => {
  test("shows native balance and imports an ERC-20 by address", async () => {
    const token = await wallet.importToken(usdt);
    expect(token).toMatchObject({ symbol: "USDT", decimals: 6, chainId: 31337 });
    const balances = await wallet.getBalances();
    expect(balances[0]).toMatchObject({ address: null, symbol: "ETH", formatted: "5.0" });
    expect(balances.find((b) => b.symbol === "USDT")?.formatted).toBe("500.0");
  });

  test("estimates and sends the native coin", async () => {
    const fee = await wallet.estimateSend({ from: me, to: recipient, amount: "0.25" });
    expect(BigInt(fee.gasLimit)).toBeGreaterThanOrEqual(21000n);
    const { hash } = await wallet.send({ from: me, to: recipient, amount: "0.25" });
    await mined(hash);
    expect(await provider.getBalance(recipient)).toBe(parseEther("0.25"));
    await wallet.refreshPendingTransactions();
    const record = (await wallet.getActivity()).find((r) => r.hash === hash);
    expect(record).toMatchObject({ status: "confirmed", direction: "out", symbol: "ETH", value: parseEther("0.25").toString() });
  });

  test("a pending transaction whose nonce was used by another becomes dropped, not pending forever", async () => {
    // As if it had been replaced from another wallet: nonce 0 is long used, this hash was never mined.
    const ghost = `0x${"ab".repeat(32)}`;
    await wallet.activity.upsert({
      hash: ghost, chainId: 31337, from: me, to: recipient, direction: "out", token: null, symbol: "ETH",
      decimals: 18, value: "1", status: "pending", nonce: 0, timestamp: Date.now(),
    });
    // Still waiting in the pool (nonce not used yet): stays pending.
    const waiting = `0x${"cd".repeat(32)}`;
    const next = await provider.getTransactionCount(me, "latest");
    await wallet.activity.upsert({
      hash: waiting, chainId: 31337, from: me, to: recipient, direction: "out", token: null, symbol: "ETH",
      decimals: 18, value: "1", status: "pending", nonce: next + 5, timestamp: Date.now(),
    });
    await wallet.refreshPendingTransactions();
    const list = await wallet.getActivity();
    expect(list.find((r) => r.hash === ghost)?.status).toBe("dropped");
    expect(list.find((r) => r.hash === waiting)?.status).toBe("pending");
    // Tidy up so later tests see a normal history.
    await wallet.activity.upsert({ ...list.find((r) => r.hash === waiting)!, status: "dropped" });
  });

  test("sends an ERC-20 with exact decimals", async () => {
    const { hash } = await wallet.send({ from: me, to: recipient, amount: "12.345678", token: usdt });
    await mined(hash);
    const balances = await wallet.getBalances();
    expect(balances.find((b) => b.symbol === "USDT")?.formatted).toBe("487.654322");
  });

  test("rejects amounts with too many decimals and bad addresses", async () => {
    await expect(wallet.send({ from: me, to: recipient, amount: "1.1234567", token: usdt })).rejects.toMatchObject({ code: "INVALID_AMOUNT" });
    await expect(wallet.send({ from: me, to: "0x123", amount: "1" })).rejects.toMatchObject({ code: "INVALID_ADDRESS" });
  });

  test("receive: incoming token transfer appears in activity", async () => {
    const token = new (await import("ethers")).Contract(usdt, ["function transfer(address,uint256) returns (bool)"], funder);
    const tx = await token.transfer!(me, parseUnits("7", 6));
    await tx.wait();
    const incoming = (await wallet.getActivity()).find((r) => r.hash === tx.hash);
    expect(incoming).toMatchObject({ direction: "in", symbol: "USDT", value: parseUnits("7", 6).toString(), status: "confirmed" });
  });

  test("dApp: connect, then eth_sendTransaction after approval", async () => {
    const connect = wallet.request(ORIGIN, { method: "eth_requestAccounts" });
    await approveNext(wallet);
    expect(await connect).toEqual([me]);

    const before = await provider.getBalance(recipient);
    const pending = wallet.request(ORIGIN, {
      method: "eth_sendTransaction",
      params: [{ from: me, to: recipient, value: "0x" + parseEther("0.01").toString(16) }],
    });
    const [approval] = await (async () => {
      for (let i = 0; i < 200; i++) {
        const list = await wallet.getPendingApprovals();
        if (list.length) return list;
        await new Promise((r) => setTimeout(r, 10));
      }
      return [];
    })();
    expect(approval).toMatchObject({ type: "send_transaction" });
    expect((approval!.params as { fee: { gasLimit: string } }).fee.gasLimit).toBeTruthy();
    await wallet.resolveApproval(approval!.id, { approved: true });
    const hash = (await pending) as string;
    await mined(hash);
    expect((await provider.getBalance(recipient)) - before).toBe(parseEther("0.01"));
  });

  test("dApp activity says what happened: approve, token transfer, contract call, plain send", async () => {
    const erc20 = new Interface(["function approve(address,uint256)", "function transfer(address,uint256)"]);
    const run = async (params: Record<string, string>) => {
      const pending = wallet.request(ORIGIN, { method: "eth_sendTransaction", params: [{ from: me, ...params }] });
      await approveNext(wallet);
      const hash = (await pending) as string;
      await mined(hash);
      return (await wallet.getActivity()).find((r) => r.hash === hash)!;
    };
    const approve = await run({ to: usdt, data: erc20.encodeFunctionData("approve", [recipient, parseUnits("50", 6)]) });
    expect(approve).toMatchObject({ kind: "approve", approvedToken: { symbol: "USDT" } });

    const transfer = await run({ to: usdt, data: erc20.encodeFunctionData("transfer", [recipient, parseUnits("3", 6)]) });
    expect(transfer).toMatchObject({ kind: "send", token: usdt, symbol: "USDT", decimals: 6, value: parseUnits("3", 6).toString(), to: recipient });

    // Any other call (here balanceOf, sent as a transaction) is a contract interaction.
    const call = await run({ to: usdt, data: new Interface(["function balanceOf(address)"]).encodeFunctionData("balanceOf", [me]) });
    expect(call).toMatchObject({ kind: "contract", to: usdt, token: null });

    const plain = await run({ to: recipient, value: "0x1" });
    expect(plain).toMatchObject({ kind: "send", token: null });
  });

  test("dApp read calls pass through to the node", async () => {
    expect(await wallet.request(ORIGIN, { method: "eth_getBalance", params: [recipient, "latest"] })).toMatch(/^0x/);
    expect(Number(await wallet.request(ORIGIN, { method: "eth_blockNumber" }))).toBeGreaterThan(0);
  });

  test("imported mnemonic from another wallet sees the same funds", async () => {
    const other = await AcfWallet.create(memoryPlatform(), {
      pbkdf2Iterations: FAST_KDF,
      networks: [{ chainId: 31337, name: "Local", rpcUrls: [RPC()], nativeSymbol: "ETH", nativeDecimals: 18 }],
      defaultChainId: 31337,
    });
    await other.importWallet(TEST_MNEMONIC, PASSWORD);
    const [native] = await other.getBalances();
    expect(BigInt(native!.raw)).toBeGreaterThan(0n);
  });
});

describe("max send (own funded wallet)", () => {
  let w: AcfWallet;
  let addr: string;
  let token: string;
  const sink = Wallet.createRandom().address;

  beforeAll(async () => {
    const local: NetworkConfig = { chainId: 31337, name: "Local", rpcUrls: [RPC()], nativeSymbol: "ETH", nativeDecimals: 18, testnet: true };
    w = await AcfWallet.create(memoryPlatform(), { pbkdf2Iterations: FAST_KDF, networks: [local], defaultChainId: 31337 });
    await w.createWallet(PASSWORD);
    addr = (await w.getState()).selectedAddress!;
    await (await funder.sendTransaction({ to: addr, value: parseEther("1") })).wait();
    const t = await deployMockErc20(funder, "Max Token", "MAXT", 18, parseUnits("1000", 18));
    token = await t.getAddress();
    await (await (t as unknown as { transfer: (to: string, v: bigint) => Promise<{ wait: () => Promise<unknown> }> }).transfer(addr, parseUnits("123.456789", 18))).wait();
    await w.importToken(token);
  });

  test("token max sends the exact full token balance", async () => {
    const max = await w.getMaxSendAmount({ token });
    expect(max).toMatchObject({ amount: "123.456789", raw: parseUnits("123.456789", 18).toString(), symbol: "MAXT" });
    const quote = await w.estimateSend({ from: addr, to: sink, amount: "", token, max: true });
    expect(quote.amount).toBe("123.456789");
    const { hash } = await w.send({ from: addr, to: sink, amount: "", token, max: true });
    await mined(hash);
    const after = await w.getBalances();
    expect(after.find((b) => b.symbol === "MAXT")?.raw).toBe("0");
  });

  test("native max sends balance minus the reserved fee and never fails for funds", async () => {
    const before = await provider.getBalance(addr);
    const max = await w.getMaxSendAmount({});
    expect(BigInt(max.raw)).toBeLessThan(before);
    const { hash } = await w.send({ from: addr, to: sink, amount: "", max: true });
    const receipt = await mined(hash);
    expect(receipt.status).toBe(1);
    const sent = (await provider.getTransaction(hash))!.value;
    const left = await provider.getBalance(addr);
    // Everything left is the unused part of the fee reserve (gas limit x max fee minus what was charged).
    const reserved = (await provider.getTransaction(hash))!.gasLimit * (await provider.getTransaction(hash))!.maxFeePerGas!;
    expect(sent + reserved).toBe(before);
    expect(left).toBe(reserved - receipt.gasUsed * receipt.gasPrice);
    expect(await provider.getBalance(sink)).toBe(sent);
  });

  test("max with an empty native balance explains the fee problem", async () => {
    await expect(w.getMaxSendAmount({})).rejects.toMatchObject({ code: "INSUFFICIENT_FUNDS" });
  });
});

describe("chosen network fee", () => {
  test("gas options come from the chain and the chosen level is signed exactly", async () => {
    const o = await wallet.getGasOptions();
    expect(o.eip1559).toBe(true);
    expect(BigInt(o.levels.aggressive.maxFeePerGas)).toBeGreaterThanOrEqual(BigInt(o.levels.low.maxFeePerGas));
    const level = o.levels.aggressive;
    const gas = { maxFeePerGas: level.maxFeePerGas, maxPriorityFeePerGas: level.maxPriorityFeePerGas, gasLimit: "30000" };
    const quote = await wallet.estimateSend({ from: me, to: recipient, amount: "0.001", gas });
    expect(quote).toMatchObject({ gasLimit: "30000", maxFeePerGas: level.maxFeePerGas, maxPriorityFeePerGas: level.maxPriorityFeePerGas });
    const { hash } = await wallet.send({ from: me, to: recipient, amount: "0.001", gas });
    await mined(hash);
    const tx = (await provider.getTransaction(hash))!;
    expect(tx.maxFeePerGas!.toString()).toBe(level.maxFeePerGas);
    expect(tx.maxPriorityFeePerGas!.toString()).toBe(level.maxPriorityFeePerGas);
    expect(tx.gasLimit).toBe(30000n);
  });

  test("advanced values are validated", async () => {
    await expect(wallet.estimateSend({ from: me, to: recipient, amount: "0.001", gas: { maxFeePerGas: "1", maxPriorityFeePerGas: "2" } })).rejects.toMatchObject({ code: "INVALID_AMOUNT" });
    await expect(wallet.estimateSend({ from: me, to: recipient, amount: "0.001", gas: { gasLimit: "20000" } })).rejects.toMatchObject({ code: "INVALID_AMOUNT" });
  });
});

describe("plain-language send errors", () => {
  let w: AcfWallet;
  let addr: string;
  const sink = Wallet.createRandom().address;

  beforeAll(async () => {
    const local: NetworkConfig = { chainId: 31337, name: "Local", rpcUrls: [RPC()], nativeSymbol: "ETH", nativeDecimals: 18, testnet: true };
    w = await AcfWallet.create(memoryPlatform(), { pbkdf2Iterations: FAST_KDF, networks: [local], defaultChainId: 31337 });
    await w.createWallet(PASSWORD);
    addr = (await w.getState()).selectedAddress!;
    await (await funder.sendTransaction({ to: addr, value: parseEther("0.1") })).wait();
  });

  test("sending the whole balance explains that nothing is left for the fee", async () => {
    const err = await w.estimateSend({ from: addr, to: sink, amount: "0.1" }).catch((e) => e);
    expect(err).toMatchObject({ code: "INSUFFICIENT_FUNDS" });
    expect(err.message).toMatch(/^Not enough ETH left to pay the network fee \(up to [\d.]+ ETH\)\. Send a smaller amount or use Max\.$/);
    // Same plain message if it gets as far as Confirm.
    await expect(w.send({ from: addr, to: sink, amount: "0.1" })).rejects.toMatchObject({ code: "INSUFFICIENT_FUNDS" });
  });

  test("more than the balance says so directly", async () => {
    await expect(w.estimateSend({ from: addr, to: sink, amount: "5" })).rejects.toThrow("You don't have enough ETH for this amount.");
  });

  test("a token transfer with no ETH for gas asks to add ETH", async () => {
    const t = await deployMockErc20(funder, "Fee Token", "FEET", 18, parseUnits("10", 18));
    const token = await t.getAddress();
    const fresh = await AcfWallet.create(memoryPlatform(), {
      pbkdf2Iterations: FAST_KDF,
      networks: [{ chainId: 31337, name: "Local", rpcUrls: [RPC()], nativeSymbol: "ETH", nativeDecimals: 18, testnet: true }],
      defaultChainId: 31337,
    });
    await fresh.createWallet(PASSWORD);
    const owner = (await fresh.getState()).selectedAddress!;
    await (await (t as unknown as { transfer: (to: string, v: bigint) => Promise<{ wait: () => Promise<unknown> }> }).transfer(owner, parseUnits("3", 18))).wait();
    await fresh.importToken(token);
    const err = await fresh.estimateSend({ from: owner, to: sink, amount: "1", token }).catch((e) => e);
    expect(err.code).toBe("INSUFFICIENT_FUNDS");
    expect(err.message).toMatch(/^Not enough ETH to pay the network fee .* Add some ETH to this account first\.$/);
  });
});
