import { Interface, formatUnits } from "ethers";
import { MULTICALL3_ADDRESS } from "../network/networks";
import type { CoinPrice, CoinPrices, CoinSymbol } from "../types";
import type { CallProvider } from "./price-controller";

/** Chain the feeds are read from (Polygon PoS): cheap, fast, and the wallet already talks to it. */
export const CHAINLINK_CHAIN_ID = 137;

/**
 * Chainlink USD price feeds (proxy contracts) on Polygon PoS. Each was checked on-chain
 * (description, 8 decimals, updated within seconds) and against an independent price source.
 * The POL feed is still named "MATIC / USD": MATIC became POL 1:1 and the feed tracks POL.
 */
export const CHAINLINK_FEEDS: Record<CoinSymbol, { address: string; description: string }> = {
  ETH: { address: "0xF9680D99D6C9589e2a93a78A04A279e509205945", description: "ETH / USD" },
  BTC: { address: "0xc907E116054Ad103354f2D350FD2514433D57F6f", description: "BTC / USD" },
  POL: { address: "0xAB594600376Ec9fD91F8e885dADF0CE036862dE0", description: "MATIC / USD" },
  BNB: { address: "0x82a6c4AF830caa6c97bb504425f6A66165C2c26e", description: "BNB / USD" },
};
export const CHAINLINK_DECIMALS = 8;

/**
 * A price older than this is not shown. These feeds normally update every few seconds to a
 * minute, so an hour means the feed or the RPC is stuck, and an old price would mislead.
 */
export const MAX_PRICE_AGE_MS = 60 * 60_000;

/** Native coin of each mainnet that has a price. Test networks are left out on purpose: their coins are worthless. */
export const NATIVE_COIN: Record<number, CoinSymbol> = { 1: "ETH", 137: "POL", 56: "BNB" };

const feed = new Interface(["function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)"]);
const multicall = new Interface([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)",
]);

/** Reads all Chainlink coin prices in one Multicall3 call, validates them and caches the result. */
export class ChainlinkPrices {
  private cache: { at: number; prices: CoinPrices } | null = null;
  private inflight: Promise<CoinPrices> | null = null;

  constructor(
    private provider: (chainId: number) => CallProvider,
    private ttlMs = 30_000,
    private now: () => number = Date.now,
  ) {}

  async all(force = false): Promise<CoinPrices> {
    if (!force && this.cache && this.now() - this.cache.at < this.ttlMs) return this.cache.prices;
    this.inflight ??= this.fetch().finally(() => (this.inflight = null));
    return this.inflight;
  }

  private async fetch(): Promise<CoinPrices> {
    const symbols = Object.keys(CHAINLINK_FEEDS) as CoinSymbol[];
    const data = feed.encodeFunctionData("latestRoundData");
    const calls = symbols.map((s) => ({ target: CHAINLINK_FEEDS[s].address, allowFailure: true, callData: data }));
    const raw = await this.provider(CHAINLINK_CHAIN_ID).call({ to: MULTICALL3_ADDRESS, data: multicall.encodeFunctionData("aggregate3", [calls]) });
    const [results] = multicall.decodeFunctionResult("aggregate3", raw) as unknown as [Array<{ success: boolean; returnData: string }>];

    const prices: CoinPrices = {};
    symbols.forEach((symbol, i) => {
      const r = results[i];
      if (!r?.success) return;
      const p = this.validate(symbol, r.returnData);
      if (p) prices[symbol] = p;
    });
    this.cache = { at: this.now(), prices };
    return prices;
  }

  /** Returns the price only if it is positive, recent and not from the future; otherwise nothing. */
  private validate(symbol: CoinSymbol, returnData: string): CoinPrice | null {
    try {
      const [, answer, , updatedAt] = feed.decodeFunctionResult("latestRoundData", returnData) as unknown as [bigint, bigint, bigint, bigint, bigint];
      if (answer <= 0n) return null;
      const updatedMs = Number(updatedAt) * 1000;
      const age = this.now() - updatedMs;
      if (updatedMs <= 0 || age > MAX_PRICE_AGE_MS || age < -5 * 60_000) return null;
      return { symbol, price: formatUnits(answer, CHAINLINK_DECIMALS), updatedAt: updatedMs, source: "chainlink" };
    } catch {
      return null; // malformed response
    }
  }
}
