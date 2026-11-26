import { FetchRequest, Interface, JsonRpcProvider, formatUnits } from "ethers";
import type { AcfPrice, AcfPriceChanges, PriceChange, PriceWindow } from "../types";
import { ACF_POOL } from "./price-controller";

/**
 * Free, keyless Polygon RPCs that serve historical state (archive). Checked Nov 2026:
 * most public RPCs refuse past-block eth_call; Tenderly's public gateway serves full history.
 * Add your own archive URL (e.g. an Alchemy proxy) via WalletOptions.archiveRpcUrls.
 */
export const DEFAULT_ARCHIVE_RPC_URLS = ["https://polygon.gateway.tenderly.co"];

/** First block where the pool had liquidity, so priceE18() returns a price (it reverts before). */
export const ACF_POOL_LAUNCH = { block: 97_621_884, timestamp: 1_795_138_295 } as const;

/** Rolling windows, measured back from "now". 1m is a rolling 30 days. */
export const PRICE_WINDOWS: Record<PriceWindow, number> = {
  "24h": 86_400,
  "7d": 7 * 86_400,
  "1m": 30 * 86_400,
};

const pool = new Interface(["function priceE18() view returns (uint256)"]);
const hex = (n: number) => `0x${n.toString(16)}`;

/** One JSON-RPC endpoint, as a plain function so tests can stub it. */
export type RpcSend = (method: string, params: unknown[]) => Promise<unknown>;

/** Tries each archive endpoint in order; the first one that answers wins. */
export class ArchiveRpc {
  constructor(private transports: RpcSend[]) {
    if (!transports.length) throw new Error("At least one archive RPC is required");
  }

  static fromUrls(urls: string[] = DEFAULT_ARCHIVE_RPC_URLS): ArchiveRpc {
    return new ArchiveRpc(
      urls.map((url) => {
        const req = new FetchRequest(url);
        req.timeout = 10_000;
        const p = new JsonRpcProvider(req, ACF_POOL.chainId, { staticNetwork: true, batchMaxCount: 1 });
        return (method, params) => p.send(method, params);
      }),
    );
  }

  async send<T>(method: string, params: unknown[]): Promise<T> {
    let last: unknown;
    for (const t of this.transports) {
      try {
        return (await t(method, params)) as T;
      } catch (err) {
        last = err;
      }
    }
    throw last;
  }
}

interface BlockPoint {
  number: number;
  timestamp: number;
}

/**
 * ACF price change over rolling 24h / 7d / 1m windows, read straight from the pool contract
 * at past blocks (archive RPC). No database and no server: every wallet that asks in the same
 * minute computes the same target times, finds the same blocks, and gets the same numbers.
 *
 *   now     = latest block time, rounded down to the minute
 *   from    = now - window
 *   block   = last block with timestamp <= from
 *   then    = priceE18() at that block   (pool launch price if the pool is younger than the window)
 *   change% = (live price - then) / then
 */
export class PriceHistory {
  /** Block timestamps we have seen (immutable), used as anchors for the next search. */
  private times = new Map<number, number>();
  /** priceE18 at a block never changes. */
  private pricesAt = new Map<number, bigint>();
  private result: { minute: number; value: AcfPriceChanges } | null = null;
  private inflight: Promise<AcfPriceChanges> | null = null;
  /** RPC calls made, for tests and diagnostics. */
  calls = 0;

  constructor(
    private rpc: ArchiveRpc,
    private livePrice: () => Promise<AcfPrice>,
    private launch: { block: number; timestamp: number } = ACF_POOL_LAUNCH,
  ) {
    this.times.set(launch.block, launch.timestamp);
  }

  async changes(): Promise<AcfPriceChanges> {
    this.inflight ??= this.compute().finally(() => (this.inflight = null));
    return this.inflight;
  }

  private async compute(): Promise<AcfPriceChanges> {
    const [latest, live] = await Promise.all([this.latestBlock(), this.livePrice()]);
    const minute = Math.floor(latest.timestamp / 60) * 60;
    // Same minute -> same targets -> same answer; only the live price may have moved.
    if (this.result?.minute === minute) return this.withLive(this.result.value, live);

    const windows = {} as Record<PriceWindow, PriceChange>;
    for (const [w, seconds] of Object.entries(PRICE_WINDOWS) as [PriceWindow, number][]) {
      const from = minute - seconds;
      const sinceLaunch = from < this.launch.timestamp;
      const block = sinceLaunch ? this.launch.block : await this.blockAt(from, latest);
      const then = await this.priceAt(block);
      windows[w] = {
        window: w,
        seconds,
        from,
        sinceLaunch,
        block,
        blockTime: this.times.get(block)!,
        then: formatUnits(then, 18),
        thenE18: then.toString(),
        changePct: changePct(BigInt(live.priceE18), then),
      };
    }
    const value: AcfPriceChanges = {
      now: live.price,
      asOf: minute,
      latestBlock: latest.number,
      launch: { ...this.launch },
      windows,
    };
    this.result = { minute, value };
    return value;
  }

  private withLive(v: AcfPriceChanges, live: AcfPrice): AcfPriceChanges {
    const now = BigInt(live.priceE18);
    const windows = Object.fromEntries(
      Object.entries(v.windows).map(([k, c]) => [k, { ...c, changePct: changePct(now, BigInt(c.thenE18)) }]),
    ) as Record<PriceWindow, PriceChange>;
    return { ...v, now: live.price, windows };
  }

  private async latestBlock(): Promise<BlockPoint> {
    this.calls++;
    const b = await this.rpc.send<{ number: string; timestamp: string }>("eth_getBlockByNumber", ["latest", false]);
    const point = { number: Number(b.number), timestamp: Number(b.timestamp) };
    this.remember(point);
    return point;
  }

  private async blockTime(n: number): Promise<number> {
    const known = this.times.get(n);
    if (known !== undefined) return known;
    this.calls++;
    const b = await this.rpc.send<{ timestamp: string } | null>("eth_getBlockByNumber", [hex(n), false]);
    if (!b) throw new Error(`Block ${n} not found`);
    const t = Number(b.timestamp);
    this.remember({ number: n, timestamp: t });
    return t;
  }

  /**
   * Last block with timestamp <= target. Interpolation search between the closest known blocks
   * (Polygon blocks are ~2 s apart, so it usually lands within a few calls), with a binary-search
   * step whenever interpolation stops shrinking the range.
   */
  private async blockAt(target: number, latest: BlockPoint): Promise<number> {
    if (target >= latest.timestamp) return latest.number;
    let lo: BlockPoint = { number: this.launch.block, timestamp: this.launch.timestamp };
    let hi: BlockPoint = latest;
    for (const [n, t] of this.times) {
      if (t <= target && n > lo.number) lo = { number: n, timestamp: t };
      if (t > target && n < hi.number) hi = { number: n, timestamp: t };
    }
    let interpolate = true;
    while (hi.number - lo.number > 1) {
      let guess = interpolate
        ? lo.number + Math.floor(((target - lo.timestamp) * (hi.number - lo.number)) / Math.max(1, hi.timestamp - lo.timestamp))
        : Math.floor((lo.number + hi.number) / 2);
      guess = Math.min(hi.number - 1, Math.max(lo.number + 1, guess));
      const t = await this.blockTime(guess);
      const before = hi.number - lo.number;
      if (t <= target) lo = { number: guess, timestamp: t };
      else hi = { number: guess, timestamp: t };
      // Interpolation can creep one block at a time from one side; then halve instead.
      interpolate = hi.number - lo.number < before / 2 || !interpolate;
    }
    return lo.number;
  }

  private async priceAt(block: number): Promise<bigint> {
    const cached = this.pricesAt.get(block);
    if (cached !== undefined) return cached;
    this.calls++;
    const raw = await this.rpc.send<string>("eth_call", [{ to: ACF_POOL.address, data: pool.encodeFunctionData("priceE18") }, hex(block)]);
    const [value] = pool.decodeFunctionResult("priceE18", raw) as unknown as [bigint];
    if (value <= 0n) throw new Error(`No ACF price at block ${block}`);
    this.pricesAt.set(block, value);
    if (!this.times.has(block)) await this.blockTime(block);
    return value;
  }

  private remember(p: BlockPoint) {
    this.times.set(p.number, p.timestamp);
    if (this.times.size > 2_000) {
      // Keep the launch anchor; drop the oldest-inserted others.
      for (const n of this.times.keys()) {
        if (n !== this.launch.block) {
          this.times.delete(n);
          break;
        }
      }
    }
  }
}

/** Percent change with 2 decimals, truncated toward zero, from exact integers. "0.13", "-1.20", "0.00". */
export function changePct(now: bigint, then: bigint): string {
  const hundredths = ((now - then) * 10_000n) / then; // 1 = 0.01 %
  const neg = hundredths < 0n;
  const abs = neg ? -hundredths : hundredths;
  const s = `${abs / 100n}.${(abs % 100n).toString().padStart(2, "0")}`;
  return neg && abs !== 0n ? `-${s}` : s;
}
