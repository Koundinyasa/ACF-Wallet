import { Interface, formatUnits } from "ethers";
import type { AcfPrice, CoinPrices, Token } from "../types";
import { ChainlinkPrices, NATIVE_COIN } from "./chainlink";

/** UniswapACFSwap pool on Polygon PoS. priceE18() = AUSD per 1 ACF, scaled by 1e18 (PRICE_SCALE). */
export const ACF_POOL = {
  chainId: 137,
  address: "0x5bE7C47e255924776c8FEb69D8C7B08c6759bD03",
  priceScaleDecimals: 18,
} as const;

export const ACF_TOKEN: Token = {
  chainId: 137,
  address: "0x6a3DD072badABB085730346D2a5B7142bb5c4A96",
  symbol: "ACF",
  name: "Alance Token",
  decimals: 18,
};

/** The pool's quote token. Treated as 1 USD. */
export const AUSD_TOKEN: Token = {
  chainId: 137,
  address: "0xC8a6498FB5606cAA29B7d5A9Eb40204383399fBf",
  symbol: "AUSD",
  name: "Alance USD",
  decimals: 6,
};

/** Key of the native coin in prices(). */
export const NATIVE_PRICE_KEY = "native";

const pool = new Interface(["function priceE18() view returns (uint256)"]);

/** Anything that can do an eth_call: an ethers provider, or a stub in tests. */
export interface CallProvider {
  call(tx: { to: string; data: string }): Promise<string>;
}

/**
 * Live token prices in USD, as decimal strings (never floats).
 *  - ACF: read from the pool's priceE18() on Polygon, whatever network the wallet is on.
 *  - AUSD: 1 (it is the pool's quote currency).
 *  - ETH, POL, BNB, BTC: Chainlink feeds on Polygon (see chainlink.ts).
 * Results are cached briefly so the popup can poll without hammering the RPC.
 */
export class PriceController {
  private cache: AcfPrice | null = null;
  private inflight: Promise<AcfPrice> | null = null;
  readonly coins: ChainlinkPrices;

  constructor(
    private provider: (chainId: number) => CallProvider,
    private ttlMs = 20_000,
    private now: () => number = Date.now,
  ) {
    this.coins = new ChainlinkPrices(provider, 30_000, now);
  }

  /** ETH, BTC, POL and BNB in USD. Coins whose feed failed a check are missing. */
  coinPrices(): Promise<CoinPrices> {
    return this.coins.all();
  }

  async acfPrice(force = false): Promise<AcfPrice> {
    if (!force && this.cache && this.now() - this.cache.updatedAt < this.ttlMs) return this.cache;
    this.inflight ??= this.fetch().finally(() => (this.inflight = null));
    return this.inflight;
  }

  /**
   * USD price per asset on `chainId`: tokens keyed by lowercase address, the native coin as
   * "native". Missing = unknown (test network, unpriced token, or a source that failed).
   * Each source fails on its own, so a broken ACF pool never hides the POL price or vice versa.
   */
  async prices(chainId: number): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const coin = NATIVE_COIN[chainId];
    const [native, acf] = await Promise.allSettled([
      coin ? this.coins.all().then((p) => p[coin]?.price) : Promise.resolve(undefined),
      chainId === ACF_POOL.chainId ? this.acfPrice().then((p) => p.price) : Promise.resolve(undefined),
    ]);
    if (native.status === "fulfilled" && native.value) out[NATIVE_PRICE_KEY] = native.value;
    if (acf.status === "fulfilled" && acf.value) {
      out[ACF_TOKEN.address.toLowerCase()] = acf.value;
      out[AUSD_TOKEN.address.toLowerCase()] = "1";
    }
    return out;
  }

  private async fetch(): Promise<AcfPrice> {
    const raw = await this.provider(ACF_POOL.chainId).call({ to: ACF_POOL.address, data: pool.encodeFunctionData("priceE18") });
    const [value] = pool.decodeFunctionResult("priceE18", raw) as unknown as [bigint];
    if (value <= 0n) throw new Error("ACF pool returned no price");
    this.cache = {
      symbol: ACF_TOKEN.symbol,
      quote: AUSD_TOKEN.symbol,
      price: formatUnits(value, ACF_POOL.priceScaleDecimals),
      priceE18: value.toString(),
      chainId: ACF_POOL.chainId,
      pool: ACF_POOL.address,
      token: ACF_TOKEN.address,
      updatedAt: this.now(),
    };
    return this.cache;
  }
}
