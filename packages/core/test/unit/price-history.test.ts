import { AbiCoder, formatUnits } from "ethers";
import { describe, expect, test } from "vitest";
import { ArchiveRpc, PRICE_WINDOWS, PriceHistory, changePct, type AcfPrice, type RpcSend } from "../../src";

/**
 * Fake Polygon archive: blocks from `launch` onward with irregular 1-3 s gaps,
 * and a pool price that rises by 1e9 wei per block (so every block has a distinct price).
 */
function fakeChain(days: number) {
  const launch = { block: 1_000_000, timestamp: 1_790_000_000 };
  const count = Math.ceil((days * 86_400) / 2) + 10;
  const ts = new Float64Array(count);
  ts[0] = launch.timestamp;
  for (let i = 1; i < count; i++) ts[i] = ts[i - 1]! + 1 + ((i * 7919) % 3);
  const latest = launch.block + count - 1;
  const time = (n: number) => ts[n - launch.block]!;
  const priceAt = (n: number) => 10n ** 18n + BigInt(n - launch.block) * 10n ** 9n;
  let calls = 0;
  const send: RpcSend = async (method, params) => {
    calls++;
    if (method === "eth_getBlockByNumber") {
      const tag = params[0] as string;
      const n = tag === "latest" ? latest : Number.parseInt(tag, 16);
      if (n < launch.block || n > latest) return null;
      return { number: `0x${n.toString(16)}`, timestamp: `0x${time(n).toString(16)}` };
    }
    if (method === "eth_call") {
      const n = Number.parseInt(params[1] as string, 16);
      return AbiCoder.defaultAbiCoder().encode(["uint256"], [priceAt(n)]);
    }
    throw new Error(`unexpected ${method}`);
  };
  /** Ground truth: last block with timestamp <= t. */
  const lastAtOrBefore = (t: number) => {
    let lo = launch.block;
    let hi = latest;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (time(mid) <= t) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  return { launch, latest, time, priceAt, send, lastAtOrBefore, calls: () => calls };
}

const live = (e18: bigint): (() => Promise<AcfPrice>) => async () => ({
  symbol: "ACF",
  quote: "AUSD",
  price: formatUnits(e18, 18),
  priceE18: e18.toString(),
  chainId: 137,
  pool: "0x",
  token: "0x",
  updatedAt: 0,
});

describe("changePct", () => {
  test("2 decimals, truncated toward zero, signed", () => {
    const one = 10n ** 18n;
    expect(changePct(one, one)).toBe("0.00");
    expect(changePct(1_001_300_000_000_000_000n, one)).toBe("0.13");
    expect(changePct(998_800_000_000_000_000n, one)).toBe("-0.12");
    expect(changePct(2n * one, one)).toBe("100.00");
    expect(changePct(one - 1n, one)).toBe("0.00"); // tiny drop is not "-0.00"
    expect(changePct(999_413_263_156_981_131n, one)).toBe("-0.05");
  });
});

describe("price history at past blocks", () => {
  test("finds exactly the last block at or before now - window, for every window", async () => {
    const chain = fakeChain(40);
    const nowE18 = chain.priceAt(chain.latest);
    const h = new PriceHistory(new ArchiveRpc([chain.send]), live(nowE18), chain.launch);
    const r = await h.changes();

    const minute = Math.floor(chain.time(chain.latest) / 60) * 60;
    expect(r.asOf).toBe(minute);
    expect(r.latestBlock).toBe(chain.latest);
    for (const [w, seconds] of Object.entries(PRICE_WINDOWS)) {
      const c = r.windows[w as keyof typeof r.windows];
      const expected = chain.lastAtOrBefore(minute - seconds);
      expect(c.sinceLaunch).toBe(false);
      expect(c.from).toBe(minute - seconds);
      expect(c.block).toBe(expected);
      expect(c.blockTime).toBeLessThanOrEqual(c.from);
      expect(chain.time(c.block + 1)).toBeGreaterThan(c.from);
      expect(c.thenE18).toBe(chain.priceAt(expected).toString());
      expect(c.changePct).toBe(changePct(nowE18, chain.priceAt(expected)));
    }
    // Interpolation keeps this cheap even over ~1.7M blocks.
    expect(chain.calls()).toBeLessThan(60);
  });

  test("windows older than the pool use the launch price (since launch)", async () => {
    const chain = fakeChain(4.4);
    const h = new PriceHistory(new ArchiveRpc([chain.send]), live(chain.priceAt(chain.latest)), chain.launch);
    const r = await h.changes();
    expect(r.windows["24h"].sinceLaunch).toBe(false);
    for (const w of ["7d", "1m"] as const) {
      expect(r.windows[w].sinceLaunch).toBe(true);
      expect(r.windows[w].block).toBe(chain.launch.block);
      expect(r.windows[w].thenE18).toBe(chain.priceAt(chain.launch.block).toString());
    }
  });

  test("same minute reuses the blocks and only refreshes the live price", async () => {
    const chain = fakeChain(10);
    let nowE18 = 10n ** 18n;
    const h = new PriceHistory(new ArchiveRpc([chain.send]), async () => live(nowE18)(), chain.launch);
    const first = await h.changes();
    const before = chain.calls();
    nowE18 = 2n * 10n ** 18n;
    const second = await h.changes();
    expect(chain.calls() - before).toBe(1); // just the latest-block check
    expect(second.windows["24h"].block).toBe(first.windows["24h"].block);
    expect(second.now).toBe("2.0");
    expect(second.windows["24h"].changePct).toBe(changePct(nowE18, BigInt(first.windows["24h"].thenE18)));
  });

  test("falls back to the next archive RPC when one fails", async () => {
    const chain = fakeChain(2);
    const broken: RpcSend = async () => {
      throw new Error("archive requests require a token");
    };
    const h = new PriceHistory(new ArchiveRpc([broken, chain.send]), live(chain.priceAt(chain.latest)), chain.launch);
    const r = await h.changes();
    expect(r.windows["24h"].block).toBe(chain.lastAtOrBefore(r.asOf - 86_400));
  });

  test("concurrent callers share one computation", async () => {
    const chain = fakeChain(10);
    const h = new PriceHistory(new ArchiveRpc([chain.send]), live(10n ** 18n), chain.launch);
    const [a, b] = await Promise.all([h.changes(), h.changes()]);
    expect(a).toBe(b);
  });
});
