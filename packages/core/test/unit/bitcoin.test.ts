import * as btc from "@scure/btc-signer";
import { Signature, SigningKey, getBytes, hexlify, ripemd160, sha256, toBeHex } from "ethers";
import { describe, expect, test } from "vitest";
import {
  AcfWallet,
  BTC_NETWORKS,
  DUST_SATS,
  Keyring,
  MemoryStorage,
  planBtcSend,
  planBtcSweep,
  signBtcSend,
  type Utxo,
} from "../../src";
import { FAST_KDF, OTHER_PRIVATE_KEY, PASSWORD, TEST_MNEMONIC } from "../helpers/fixtures";

/** BIP-84 official test vector mnemonic. */
const BIP84_MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const MAINNET = BTC_NETWORKS.find((n) => n.id === "btc")!;
const TESTNET = BTC_NETWORKS.find((n) => n.id === "btc-testnet4")!;

describe("bitcoin keys from the same recovery phrase", () => {
  test("BIP-84 vectors: account 0 mainnet + testnet", () => {
    const k = Keyring.fromNewPhrase(BIP84_MNEMONIC);
    const a = k.accounts()[0]!;
    expect(a.btc).toEqual({
      btc: "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu",
      "btc-testnet4": "tb1q6rz28mcfaxtmd6v789l9rrlrusdprr9pqcpvkl",
    });
    expect(k.btcKey(a.address, MAINNET).path).toBe("m/84'/0'/0'/0/0");
    expect(k.btcKey(a.address, TESTNET).path).toBe("m/84'/1'/0'/0/0");
  });

  test("account N pairs with BTC account N'; imported keys have no BTC", () => {
    const k = Keyring.fromNewPhrase(TEST_MNEMONIC);
    const second = k.addHdAccount();
    expect(k.btcKey(second.address, MAINNET).path).toBe("m/84'/0'/1'/0/0");
    expect(second.btc!.btc).not.toBe(k.accounts()[0]!.btc!.btc);
    const imported = k.importPrivateKey(OTHER_PRIVATE_KEY);
    expect(imported.btc).toBeUndefined();
    expect(() => k.btcKey(imported.address, MAINNET)).toThrow(/no Bitcoin address/);
  });

  test("the btc key matches the advertised address", () => {
    const k = Keyring.fromNewPhrase(BIP84_MNEMONIC);
    const a = k.accounts()[0]!;
    const key = k.btcKey(a.address, MAINNET);
    expect(key.address).toBe(a.btc!.btc);
    expect(btc.getAddress("wpkh", key.privateKey, btc.NETWORK)).toBe(a.btc!.btc);
  });
});

describe("coin selection", () => {
  const u = (value: number, confirmed = true, n = 0): Utxo => ({ txid: `${n}`.padStart(64, "a"), vout: 0, value, confirmed });

  test("pays amount + fee and returns change", () => {
    const plan = planBtcSend([u(100_000)], 30_000n, 2);
    // 1 input, 2 outputs: 10.5 + 68 + 62 = 140.5 vB -> 281 sats at 2 sat/vB
    expect(plan.fee).toBe(281n);
    expect(plan.change).toBe(100_000n - 30_000n - 281n);
    expect(plan.amount + plan.fee + plan.change).toBe(100_000n);
  });

  test("dust change is left to the miner instead of creating an output", () => {
    const plan = planBtcSend([u(30_500)], 30_000n, 2);
    expect(plan.change).toBe(0n);
    expect(plan.fee).toBe(500n);
    expect(plan.change === 0n || plan.change >= DUST_SATS).toBe(true);
  });

  test("prefers confirmed coins, then the largest", () => {
    const plan = planBtcSend([u(50_000, false, 1), u(20_000, true, 2), u(40_000, true, 3)], 30_000n, 1);
    expect(plan.inputs.map((x) => x.value)).toEqual([40_000]);
  });

  test("combines coins when needed and refuses when funds are short", () => {
    expect(planBtcSend([u(20_000, true, 1), u(20_000, true, 2)], 30_000n, 1).inputs).toHaveLength(2);
    expect(() => planBtcSend([u(10_000)], 30_000n, 1)).toThrow(/Not enough BTC/);
    expect(() => planBtcSend([u(10_000)], 100n, 1)).toThrow(/Minimum amount/);
  });
});

describe("max (sweep)", () => {
  const u = (value: number, n = 0): Utxo => ({ txid: `${n}`.padStart(64, "b"), vout: n, value, confirmed: n % 2 === 0 });

  test("spends every coin into one output: amount = total - fee, no change", () => {
    const plan = planBtcSweep([u(60_000, 0), u(40_000, 1), u(5_000, 2)], 2);
    // 3 inputs, 1 output: 10.5 + 204 + 31 = 245.5 vB -> 491 sats
    expect(plan.inputs).toHaveLength(3);
    expect(plan.fee).toBe(491n);
    expect(plan.change).toBe(0n);
    expect(plan.amount).toBe(105_000n - 491n);
  });

  test("refuses when there is nothing to send or only dust after the fee", () => {
    expect(() => planBtcSweep([], 1)).toThrow(/no BTC/);
    expect(() => planBtcSweep([u(700)], 2)).toThrow(/too small/);
  });
});

describe("signing", () => {
  test("signs a p2wpkh spend that decodes to exactly the planned outputs", () => {
    const k = Keyring.fromNewPhrase(BIP84_MNEMONIC);
    const key = k.btcKey(k.accounts()[0]!.address, TESTNET);
    const plan = planBtcSend([{ txid: "11".repeat(32), vout: 1, value: 100_000, confirmed: true }], 25_000n, 3);
    const to = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
    const signed = signBtcSend({ plan, network: TESTNET, privateKey: key.privateKey, publicKey: key.publicKey, to });

    const tx = btc.Transaction.fromRaw(getBytes(`0x${signed.hex}`));
    expect(tx.id).toBe(signed.txid);
    expect(tx.inputsLength).toBe(1);
    expect(tx.outputsLength).toBe(2);
    const net = btc.TEST_NETWORK;
    const out0 = tx.getOutput(0);
    const out1 = tx.getOutput(1);
    expect(btc.Address(net).encode(btc.OutScript.decode(out0.script!))).toBe(to);
    expect(out0.amount).toBe(25_000n);
    expect(btc.Address(net).encode(btc.OutScript.decode(out1.script!))).toBe(key.address);
    expect(out1.amount).toBe(plan.change);
    // Witness = [signature, our public key]
    const witness = tx.getInput(0).finalScriptWitness!;
    expect(witness).toHaveLength(2);
    expect(hexlify(witness[1]!)).toBe(hexlify(key.publicKey));
    expect(signed.vsize).toBeLessThanOrEqual(plan.vsize);

    // Independent check with ethers' secp256k1: the DER signature over the BIP-143 sighash
    // must recover to our public key (so a node would accept the witness).
    const sigWithType = witness[0]!;
    expect(sigWithType.at(-1)).toBe(btc.SigHash.ALL);
    const scriptCode = btc.OutScript.encode({ type: "pkh", hash: getBytes(ripemd160(sha256(key.publicKey))) });
    const digest = tx.preimageWitnessV0(0, scriptCode, btc.SigHash.ALL, 100_000n);
    const { r, s } = parseDer(sigWithType.slice(0, -1));
    const recovered = [27, 28].map((v) =>
      SigningKey.computePublicKey(SigningKey.recoverPublicKey(digest, Signature.from({ r: toBeHex(r, 32), s: toBeHex(s, 32), v })), true),
    );
    expect(recovered).toContain(hexlify(key.publicKey));
  });
});

async function setupSelf() {
  let address = "";
  const fakeFetch = async (url: string) => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify(
        url.endsWith("/txs")
          ? [
              {
                txid: "66".repeat(32),
                fee: 300,
                status: { confirmed: true, block_time: 1_790_000_000 },
                vin: [{ prevout: { scriptpubkey_address: address, value: 10_000 } }],
                vout: [{ value: 0 }, { scriptpubkey_address: address, value: 9_700 }],
              },
            ]
          : {},
      ),
  });
  const w = await AcfWallet.create(
    { persistent: new MemoryStorage(), session: new MemoryStorage() },
    { pbkdf2Iterations: FAST_KDF, btcFetch: fakeFetch },
  );
  await w.importWallet(BIP84_MNEMONIC, PASSWORD);
  address = (await w.getAccounts())[0]!.btc!.btc!;
  return { w, address };
}

test("history: when another party also funded the tx, show only our balance change", async () => {
  // Real mainnet tx 712b7bff…: one input each from us and someone else (294 sats), one 402-sat output, fee 186.
  let address = "";
  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify([
        {
          txid: "712b7bff42f0f2bccfd82b04a29be860125e3964f200c0cc0a0cd83c831ba202",
          fee: 186,
          status: { confirmed: true, block_time: 1_790_000_000 },
          vin: [
            { prevout: { scriptpubkey_address: "bc1qp20qa8v9cfetln9kqe0rc4s7jr6tndfvg083l8", value: 294 } },
            { prevout: { scriptpubkey_address: address, value: 294 } },
          ],
          vout: [{ scriptpubkey_address: "bc1qm5j66gdelzte8lq0znnw7ed75gd5mccc63pp49", value: 402 }],
        },
      ]),
  });
  const w = await AcfWallet.create(
    { persistent: new MemoryStorage(), session: new MemoryStorage() },
    { pbkdf2Iterations: FAST_KDF, btcFetch: fakeFetch },
  );
  await w.importWallet(BIP84_MNEMONIC, PASSWORD);
  address = (await w.getAccounts())[0]!.btc!.btc!;
  const [t] = await w.getBtcActivity();
  expect(t).toMatchObject({ direction: "out", value: "294" });
});

describe("wallet bitcoin API (fake mempool.space)", () => {
  async function setup() {
    const posted: string[] = [];
    let address = "";
    const fakeFetch = async (url: string, init?: { method?: string; body?: string }) => {
      const reply = (body: unknown, status = 200) => ({ ok: status < 400, status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
      if (init?.method === "POST") {
        posted.push(init.body!);
        return reply(btc.Transaction.fromRaw(getBytes(`0x${init.body!}`)).id);
      }
      if (url.endsWith("/v1/fees/recommended")) return reply({ fastestFee: 12.4, halfHourFee: 6, hourFee: 2, economyFee: 1, minimumFee: 1 });
      if (url.endsWith(`/address/${address}`)) {
        return reply({ chain_stats: { funded_txo_sum: 150_000, spent_txo_sum: 50_000 }, mempool_stats: { funded_txo_sum: 5_000, spent_txo_sum: 0 } });
      }
      if (url.endsWith(`/address/${address}/utxo`)) {
        return reply([
          { txid: "22".repeat(32), vout: 0, value: 100_000, status: { confirmed: true } },
          { txid: "33".repeat(32), vout: 1, value: 5_000, status: { confirmed: false } },
        ]);
      }
      if (url.endsWith(`/address/${address}/txs`)) {
        return reply([
          {
            txid: "44".repeat(32),
            fee: 200,
            status: { confirmed: true, block_time: 1_790_000_000 },
            vin: [{ prevout: { scriptpubkey_address: address, value: 80_000 } }],
            vout: [{ scriptpubkey_address: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", value: 30_000 }, { scriptpubkey_address: address, value: 49_800 }],
          },
          {
            txid: "55".repeat(32),
            fee: 150,
            status: { confirmed: false },
            vin: [{ prevout: { scriptpubkey_address: "tb1qsender", value: 9_000 } }],
            vout: [{ scriptpubkey_address: address, value: 5_000 }],
          },
        ]);
      }
      return reply("not found", 404);
    };
    const w = await AcfWallet.create(
      { persistent: new MemoryStorage(), session: new MemoryStorage() },
      { pbkdf2Iterations: FAST_KDF, btcFetch: fakeFetch },
    );
    await w.importWallet(BIP84_MNEMONIC, PASSWORD);
    await w.selectBtcNetwork("btc-testnet4");
    address = (await w.getAccounts())[0]!.btc!["btc-testnet4"]!;
    return { w, posted, address };
  }

  test("selecting Bitcoin keeps the EVM chain for dApps", async () => {
    const { w } = await setup();
    const s = await w.getState();
    expect(s.btcNetwork).toBe("btc-testnet4");
    expect(s.chainId).toBe(11155111);
    await w.switchNetwork(s.chainId); // same EVM chain: still leaves the Bitcoin view
    expect((await w.getState()).btcNetwork).toBeNull();
  });

  test("balance, fees and history (incoming included)", async () => {
    const { w, address } = await setup();
    expect(await w.getBtcBalance()).toMatchObject({ address, confirmed: "100000", unconfirmed: "5000", total: "105000", formatted: "0.00105" });
    expect(await w.getBtcFees()).toEqual({ slow: 2, normal: 6, fast: 13 });
    const [out, inc] = await w.getBtcActivity();
    expect(out).toMatchObject({ direction: "out", value: "30000", fee: "200", status: "confirmed" });
    expect(inc).toMatchObject({ direction: "in", value: "5000", status: "pending", counterparty: "tb1qsender" });
  });

  test("history: a spend back to ourselves plus a 0-value data output is 'self', costing only the fee", async () => {
    const { w, address } = await setupSelf();
    const [self] = await w.getBtcActivity();
    expect(self).toMatchObject({ direction: "self", value: "300", counterparty: address });
  });

  test("estimate then send: signs locally and broadcasts the planned transaction", async () => {
    const { w, posted, address } = await setup();
    const req = { to: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", amount: "0.0003", feeRate: 5 };
    const quote = await w.estimateBtcSend(req);
    expect(quote).toMatchObject({ from: address, amountSats: "30000", feeRate: 5 });
    const { txid } = await w.sendBtc(req);
    expect(posted).toHaveLength(1);
    const tx = btc.Transaction.fromRaw(getBytes(`0x${posted[0]!}`));
    expect(tx.id).toBe(txid);
    expect(tx.getOutput(0).amount).toBe(30_000n);
    expect(BigInt(quote.feeSats)).toBe(100_000n - 30_000n - tx.getOutput(1).amount!);
  });

  test("max: quote and send drain every UTXO into a single output", async () => {
    const { w, posted } = await setup();
    const max = await w.getBtcMaxSend({ feeRate: 3 });
    // UTXOs 100,000 + 5,000; 2 inputs + 1 output = 177.5 vB -> 533 sats at 3 sat/vB
    expect(max).toMatchObject({ raw: String(105_000 - 533), feeSats: "533", symbol: "tBTC" });
    const req = { to: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", amount: "", max: true, feeRate: 3 };
    const quote = await w.estimateBtcSend(req);
    expect(quote).toMatchObject({ amountSats: max.raw, feeSats: "533", amountFormatted: max.amount, totalFormatted: "0.00105" });
    await w.sendBtc(req);
    const tx = btc.Transaction.fromRaw(getBytes(`0x${posted[0]!}`));
    expect(tx.inputsLength).toBe(2);
    expect(tx.outputsLength).toBe(1);
    expect(tx.getOutput(0).amount).toBe(BigInt(max.raw));
  });

  test("rejects wrong-network addresses, bad amounts and overspending", async () => {
    const { w } = await setup();
    await expect(w.estimateBtcSend({ to: "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu", amount: "0.0001", feeRate: 1 })).rejects.toMatchObject({ code: "INVALID_ADDRESS" });
    await expect(w.estimateBtcSend({ to: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", amount: "abc", feeRate: 1 })).rejects.toMatchObject({ code: "INVALID_AMOUNT" });
    await expect(w.estimateBtcSend({ to: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", amount: "0.000000001", feeRate: 1 })).rejects.toMatchObject({ code: "INVALID_AMOUNT" });
    await expect(w.estimateBtcSend({ to: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", amount: "1", feeRate: 1 })).rejects.toMatchObject({ code: "INSUFFICIENT_FUNDS" });
  });
});

/** Minimal DER decoder for an ECDSA signature: 30 len 02 rlen r 02 slen s. */
function parseDer(der: Uint8Array): { r: bigint; s: bigint } {
  expect(der[0]).toBe(0x30);
  let i = 2;
  const int = () => {
    expect(der[i]).toBe(0x02);
    const len = der[i + 1]!;
    const v = BigInt(hexlify(der.slice(i + 2, i + 2 + len)));
    i += 2 + len;
    return v;
  };
  return { r: int(), s: int() };
}
