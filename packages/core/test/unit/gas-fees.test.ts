import { describe, expect, test } from "vitest";
import { computeGasOptions, networkStatus, type FeeHistory } from "../../src";

const gwei = (n: number) => BigInt(Math.round(n * 1e9));
const hex = (v: bigint) => `0x${v.toString(16)}`;

/** 5 blocks; tips at p10/p50/p90 per block; base fee rises to 31 gwei next. */
const history: FeeHistory = {
  baseFeePerGas: [28, 29, 29, 30, 30, 31].map((g) => hex(gwei(g))),
  gasUsedRatio: [0.9, 0.8, 0.75, 0.85, 0.7],
  reward: [
    [30, 30, 32],
    [30, 31, 35],
    [0, 0, 0], // empty block: ignored
    [29, 30, 33],
    [30, 30, 40],
  ].map((r) => r.map((g) => hex(gwei(g)))),
};

describe("gas levels from fee history", () => {
  test("median tip per percentile, max fee = next base x headroom + tip", () => {
    const o = computeGasOptions({ chainId: 80002, history, blockTimeSec: 2, fallbackPriority: gwei(1), legacyGasPrice: null });
    expect(o.eip1559).toBe(true);
    expect(o.baseFee).toBe(gwei(31).toString());
    // medians of non-zero tips: p10 [29,30,30,30] -> 30, p50 [30,30,30,31] -> 30, p90 [32,33,35,40] -> 35
    expect(o.levels.low.maxPriorityFeePerGas).toBe(gwei(30).toString());
    expect(o.levels.market.maxPriorityFeePerGas).toBe(gwei(30).toString());
    expect(o.levels.aggressive.maxPriorityFeePerGas).toBe(gwei(35).toString());
    expect(o.levels.low.maxFeePerGas).toBe(((gwei(31) * 110n) / 100n + gwei(30)).toString());
    expect(o.levels.market.maxFeePerGas).toBe(((gwei(31) * 125n) / 100n + gwei(30)).toString());
    expect(o.levels.aggressive.maxFeePerGas).toBe(((gwei(31) * 150n) / 100n + gwei(35)).toString());
    expect(o.status).toBe("busy");
    expect(o.levels.market).toMatchObject({ minWaitSec: 2, maxWaitSec: 4 });
  });

  test("levels never go down from low to aggressive; no tips -> fallback", () => {
    const quiet: FeeHistory = { baseFeePerGas: [hex(gwei(1)), hex(gwei(1))], gasUsedRatio: [0.1], reward: [[hex(0n), hex(0n), hex(gwei(2))]] };
    const o = computeGasOptions({ chainId: 1, history: quiet, blockTimeSec: 12, fallbackPriority: gwei(1), legacyGasPrice: null });
    expect(o.levels.low.maxPriorityFeePerGas).toBe(gwei(1).toString());
    expect(o.levels.market.maxPriorityFeePerGas).toBe(gwei(1).toString());
    expect(o.levels.aggressive.maxPriorityFeePerGas).toBe(gwei(2).toString());
    expect(o.status).toBe("quiet");
    expect(o.levels.low.maxWaitSec).toBe(48);
  });

  test("legacy chain: gas price tiers", () => {
    const o = computeGasOptions({ chainId: 99, history: null, blockTimeSec: 3, fallbackPriority: 0n, legacyGasPrice: gwei(5) });
    expect(o.eip1559).toBe(false);
    expect(o.levels.low.gasPrice).toBe(gwei(5).toString());
    expect(o.levels.market.gasPrice).toBe(gwei(5.5).toString());
    expect(o.levels.aggressive.gasPrice).toBe(gwei(6.25).toString());
  });

  test("status thresholds", () => {
    expect(networkStatus([0.2, 0.3])).toBe("quiet");
    expect(networkStatus([0.5, 0.6])).toBe("stable");
    expect(networkStatus([0.8, 0.9])).toBe("busy");
  });
});
