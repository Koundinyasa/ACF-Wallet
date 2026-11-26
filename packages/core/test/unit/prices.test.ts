import { AbiCoder, id } from "ethers";
import { describe, expect, test } from "vitest";
import { ACF_POOL, ACF_TOKEN, AUSD_TOKEN, PriceController, type CallProvider } from "../../src";

/** Stub RPC that answers priceE18() with `value` and counts calls. */
function stub(value: bigint) {
  const calls: { chainId: number; to: string; data: string }[] = [];
  const provider = (chainId: number): CallProvider => ({
    call: async (tx) => {
      calls.push({ chainId, ...tx });
      return AbiCoder.defaultAbiCoder().encode(["uint256"], [value]);
    },
  });
  return { provider, calls };
}

describe("ACF price", () => {
  test("reads priceE18 from the Polygon pool and formats it exactly", async () => {
    const { provider, calls } = stub(999413263156981131n);
    const p = new PriceController(provider);
    const price = await p.acfPrice();
    expect(price).toMatchObject({ symbol: "ACF", quote: "AUSD", price: "0.999413263156981131", chainId: 137 });
    // eth_call on Polygon to the pool with exactly the priceE18() selector (no arguments).
    expect(calls).toEqual([{ chainId: 137, to: ACF_POOL.address, data: id("priceE18()").slice(0, 10) }]);
  });

  test("caches for the TTL and shares one in-flight request", async () => {
    let t = 1_000;
    const { provider, calls } = stub(2n * 10n ** 18n);
    const p = new PriceController(provider, 20_000, () => t);
    await Promise.all([p.acfPrice(), p.acfPrice(), p.acfPrice()]);
    expect(calls).toHaveLength(1);
    t += 19_999;
    await p.acfPrice();
    expect(calls).toHaveLength(1);
    t += 2;
    expect((await p.acfPrice()).price).toBe("2.0");
    expect(calls).toHaveLength(2);
  });

  test("prices() only knows Polygon tokens; AUSD is 1", async () => {
    const p = new PriceController(stub(5n * 10n ** 17n).provider);
    expect(await p.prices(1)).toEqual({});
    expect(await p.prices(137)).toEqual({
      [ACF_TOKEN.address.toLowerCase()]: "0.5",
      [AUSD_TOKEN.address.toLowerCase()]: "1",
    });
  });

  test("a zero price is an error, not $0", async () => {
    await expect(new PriceController(stub(0n).provider).acfPrice()).rejects.toThrow(/no price/);
  });
});
