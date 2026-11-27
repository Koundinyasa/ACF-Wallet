import { AbiCoder, Interface } from "ethers";
import { describe, expect, test } from "vitest";
import { CHAINLINK_FEEDS, ChainlinkPrices, MAX_PRICE_AGE_MS, NATIVE_PRICE_KEY, PriceController, type CallProvider } from "../../src";

const NOW = 1_800_000_000_000; // ms
const coder = AbiCoder.defaultAbiCoder();
const multicall = new Interface([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)",
]);
const round = (answer: bigint, updatedSec: number) => coder.encode(["uint80", "int256", "uint256", "uint256", "uint80"], [1n, answer, updatedSec, updatedSec, 1n]);

type Feed = { ok?: boolean; answer?: bigint; ageMs?: number; raw?: string };

/** Fake Polygon RPC answering the Multicall3 call with the given feed results (ETH, BTC, POL, BNB order). */
function stub(feeds: Record<string, Feed>, counter = { calls: 0 }): (chainId: number) => CallProvider {
  return (chainId) => ({
    async call(tx) {
      expect(chainId).toBe(137);
      counter.calls++;
      const [calls] = multicall.decodeFunctionData("aggregate3", tx.data) as unknown as [Array<{ target: string }>];
      const results = calls.map((c) => {
        const symbol = Object.keys(CHAINLINK_FEEDS).find((k) => CHAINLINK_FEEDS[k as keyof typeof CHAINLINK_FEEDS].address === c.target)!;
        const f = feeds[symbol] ?? { ok: false };
        if (f.ok === false) return { success: false, returnData: "0x" };
        return { success: true, returnData: f.raw ?? round(f.answer ?? 1n, Math.floor((NOW - (f.ageMs ?? 10_000)) / 1000)) };
      });
      return multicall.encodeFunctionResult("aggregate3", [results]);
    },
  });
}

describe("Chainlink coin prices", () => {
  test("reads all four feeds in one call and formats 8-decimal answers", async () => {
    const counter = { calls: 0 };
    const c = new ChainlinkPrices(
      stub({ ETH: { answer: 173_481_000_000n }, BTC: { answer: 6_162_933_866_095n }, POL: { answer: 7_860_038n }, BNB: { answer: 56_558_697_960n } }, counter),
      30_000,
      () => NOW,
    );
    const p = await c.all();
    expect(counter.calls).toBe(1);
    expect(p.ETH).toMatchObject({ price: "1734.81", source: "chainlink" });
    expect(p.BTC!.price).toBe("61629.33866095");
    expect(p.POL!.price).toBe("0.07860038");
    expect(p.BNB!.price).toBe("565.5869796");
    expect(p.ETH!.updatedAt).toBe(Math.floor((NOW - 10_000) / 1000) * 1000);
  });

  test("drops stale, zero, negative, future-dated, failed and malformed answers; keeps the rest", async () => {
    const c = new ChainlinkPrices(
      stub({
        ETH: { answer: 100n, ageMs: MAX_PRICE_AGE_MS + 1000 },
        BTC: { answer: 0n },
        POL: { answer: -5n },
        BNB: { answer: 100_000_000n, ageMs: -10 * 60_000 },
      }),
      30_000,
      () => NOW,
    );
    expect(await c.all()).toEqual({});

    const mixed = new ChainlinkPrices(stub({ ETH: { ok: false }, BTC: { raw: "0x1234" }, POL: { answer: 100_000_000n } }), 30_000, () => NOW);
    expect(Object.keys(await mixed.all())).toEqual(["POL"]);
  });

  test("caches for the TTL and shares one request between concurrent callers", async () => {
    let t = NOW;
    const counter = { calls: 0 };
    const c = new ChainlinkPrices(stub({ ETH: { answer: 100_000_000n } }, counter), 30_000, () => t);
    await Promise.all([c.all(), c.all(), c.all()]);
    expect(counter.calls).toBe(1);
    t += 29_000;
    await c.all();
    expect(counter.calls).toBe(1);
    t += 2_000;
    await c.all();
    expect(counter.calls).toBe(2);
  });

  test("native coin price per mainnet; none on test networks; ACF failure doesn't hide POL", async () => {
    const chainlink = stub({ ETH: { answer: 200_000_000_000n }, POL: { answer: 8_000_000n }, BNB: { answer: 60_000_000_000n } });
    // The ACF pool call is a plain eth_call (not Multicall3); make it fail.
    const provider = (chainId: number): CallProvider => ({
      async call(tx) {
        if (tx.data.startsWith(multicall.getFunction("aggregate3")!.selector)) return chainlink(chainId).call(tx);
        throw new Error("pool down");
      },
    });
    const prices = new PriceController(provider, 20_000, () => NOW);
    expect(await prices.prices(1)).toEqual({ [NATIVE_PRICE_KEY]: "2000.0" });
    expect(await prices.prices(56)).toEqual({ [NATIVE_PRICE_KEY]: "600.0" });
    expect(await prices.prices(137)).toEqual({ [NATIVE_PRICE_KEY]: "0.08" });
    for (const testnet of [11155111, 80002, 31337]) expect(await prices.prices(testnet)).toEqual({});
  });
});
