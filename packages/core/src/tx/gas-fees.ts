import type { GasLevel, GasLevelOption, GasOptions } from "../types";

/**
 * Low / Market / Aggressive fee levels computed from the chain itself (eth_feeHistory),
 * so no gas API is needed. MetaMask shows the same three levels from its own API.
 *
 *   priority fee = median, over the last N blocks, of the tip paid at the 10th / 50th / 90th
 *                  percentile of each block (empty blocks ignored)
 *   max fee      = next base fee x headroom + priority fee
 *                  (headroom lets the tx survive base-fee increases while it waits)
 */
export const FEE_HISTORY_BLOCKS = 20;
export const FEE_PERCENTILES = [10, 50, 90] as const;
const LEVELS: GasLevel[] = ["low", "market", "aggressive"];
/** Base-fee headroom per level, in percent. Base fee can rise 12.5 % per full block. */
const HEADROOM: Record<GasLevel, bigint> = { low: 110n, market: 125n, aggressive: 150n };
/** How many blocks each level is expected to wait (min, max). */
const WAIT_BLOCKS: Record<GasLevel, [number, number]> = { low: [1, 4], market: [1, 2], aggressive: [1, 1] };
/** Legacy (no EIP-1559) gas price multipliers, in percent of the node's suggestion. */
const LEGACY: Record<GasLevel, bigint> = { low: 100n, market: 110n, aggressive: 125n };

export interface FeeHistory {
  baseFeePerGas?: string[];
  gasUsedRatio: number[];
  reward?: string[][];
}

const median = (xs: bigint[]) => {
  if (!xs.length) return 0n;
  const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return s[Math.floor(s.length / 2)]!;
};

const waits = (level: GasLevel, blockTimeSec: number) => {
  const [a, b] = WAIT_BLOCKS[level];
  return { minWaitSec: Math.max(1, Math.round(a * blockTimeSec)), maxWaitSec: Math.max(1, Math.round(b * blockTimeSec)) };
};

/** Network status from how full recent blocks were. */
export function networkStatus(gasUsedRatio: number[]): GasOptions["status"] {
  if (!gasUsedRatio.length) return "stable";
  const avg = gasUsedRatio.reduce((s, x) => s + x, 0) / gasUsedRatio.length;
  return avg > 0.7 ? "busy" : avg < 0.45 ? "quiet" : "stable";
}

/**
 * Builds the three levels. `fallbackPriority` is used when recent blocks paid no tips
 * (e.g. a local dev chain or very quiet network).
 */
export function computeGasOptions(opts: {
  chainId: number;
  history: FeeHistory | null;
  blockTimeSec: number;
  fallbackPriority: bigint;
  legacyGasPrice: bigint | null;
}): GasOptions {
  const { chainId, history, blockTimeSec } = opts;
  const nextBase = history?.baseFeePerGas?.length ? BigInt(history.baseFeePerGas[history.baseFeePerGas.length - 1]!) : null;

  // Legacy chain: no base fee. Offer gas price tiers instead.
  if (nextBase === null) {
    const gp = opts.legacyGasPrice ?? 0n;
    const levels = Object.fromEntries(
      LEVELS.map((l) => {
        const price = (gp * LEGACY[l]) / 100n;
        return [l, { maxFeePerGas: price.toString(), maxPriorityFeePerGas: "0", gasPrice: price.toString(), ...waits(l, blockTimeSec) }];
      }),
    ) as Record<GasLevel, GasLevelOption>;
    return { chainId, eip1559: false, baseFee: "0", levels, status: networkStatus(history?.gasUsedRatio ?? []), blockTimeSec };
  }

  const tips = FEE_PERCENTILES.map((_, i) =>
    median((history?.reward ?? []).map((r) => BigInt(r[i] ?? "0x0")).filter((x) => x > 0n)),
  );
  // Fill gaps (no tips seen) and keep low <= market <= aggressive.
  let prev = 0n;
  const priority = tips.map((t) => {
    const v = t > 0n ? t : opts.fallbackPriority;
    prev = v > prev ? v : prev;
    return prev;
  });
  const levels = Object.fromEntries(
    LEVELS.map((l, i) => {
      const p = priority[i]!;
      const maxFee = (nextBase * HEADROOM[l]) / 100n + p;
      return [l, { maxFeePerGas: maxFee.toString(), maxPriorityFeePerGas: p.toString(), ...waits(l, blockTimeSec) }];
    }),
  ) as Record<GasLevel, GasLevelOption>;
  return { chainId, eip1559: true, baseFee: nextBase.toString(), levels, status: networkStatus(history?.gasUsedRatio ?? []), blockTimeSec };
}
