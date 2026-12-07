import { getAddress, isAddress } from "ethers";
import { sanitizeLabel } from "../sanitize";
import type { TxRecord } from "../types";
import type { HistorySource } from "../activity/activity-store";

/**
 * Client for the PIKS API (our Cloudflare Worker in front of Alchemy; separate repo "piks-api").
 * It only reads public chain data for an address: token balances with logos and prices, and
 * transfer history. Everything it returns is treated as untrusted input and checked here.
 */

export type Fetch = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface MarketToken {
  /** Checksummed token address, or null for the network's own coin. */
  address: string | null;
  symbol: string;
  name: string;
  decimals: number;
  /** Raw balance (base units). */
  balance: string;
  /** Image URL on the PIKS API (/v1/logo), or null. */
  logo: string | null;
  /** USD price as a plain decimal string ("0.25"), or null. */
  price: string | null;
  /** Lookalike name/symbol (scam pattern). Never shown or auto-added. */
  suspicious: boolean;
}

const TIMEOUT_MS = 6_000;
/** Answers are reused this long, so the home screen and its price poll do not each call the API. */
const CACHE_MS = 30_000;

export class PiksApi {
  readonly baseUrl: string;
  private cache = new Map<string, { at: number; value: Promise<MarketToken[]> }>();

  /**
   * @param clientId Who is calling, e.g. "chrome-extension://<id>". Sent as x-piks-extension:
   *   Chrome sends no Origin header from an extension's service worker, so the API needs this.
   */
  constructor(
    baseUrl: string,
    private fetcher: Fetch = (url, init) => fetch(url, init),
    private now: () => number = Date.now,
    private clientId?: string,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  /** Tokens the address holds on `chainId`, with logos and USD prices. Cached briefly. */
  tokens(chainId: number, address: string): Promise<MarketToken[]> {
    const key = `${chainId}:${address.toLowerCase()}`;
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < CACHE_MS) return hit.value;
    const value = this.get(`/v1/tokens?chainId=${chainId}&address=${address}`).then((body) => this.parseTokens(body));
    this.cache.set(key, { at: this.now(), value });
    value.catch(() => this.cache.delete(key)); // a failure is not remembered
    return value;
  }

  /** Newest transfers (first page of each direction), as activity records. Scam transfers are left out. */
  async history(chainId: number, address: string): Promise<TxRecord[]> {
    const body = (await this.get(`/v1/history?chainId=${chainId}&address=${address}`)) as { transfers?: unknown };
    if (!Array.isArray(body?.transfers)) throw new Error("PIKS API: bad history answer");
    const me = address.toLowerCase();
    const out: TxRecord[] = [];
    for (const t of body.transfers as RawTransfer[]) {
      const r = toRecord(t, chainId, me);
      if (r) out.push(r);
    }
    return out;
  }

  /** Use as the wallet's HistorySource. */
  historySource(): HistorySource {
    return { fetch: ({ chainId, address }) => this.history(chainId, address) };
  }

  private async get(path: string): Promise<unknown> {
    const res = await this.fetcher(this.baseUrl + path, {
      headers: { accept: "application/json", ...(this.clientId ? { "x-piks-extension": this.clientId } : {}) },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`PIKS API: HTTP ${res.status}`);
    return res.json();
  }

  private parseTokens(body: unknown): MarketToken[] {
    const list = (body as { tokens?: unknown })?.tokens;
    if (!Array.isArray(list)) throw new Error("PIKS API: bad tokens answer");
    const out: MarketToken[] = [];
    for (const t of list as RawToken[]) {
      if (t.address !== null && !isAddress(t.address)) continue;
      if (!Number.isInteger(t.decimals) || t.decimals! < 0 || t.decimals! > 36) continue;
      if (typeof t.balance !== "string" || !/^\d{1,80}$/.test(t.balance)) continue;
      const symbol = sanitizeLabel(t.symbol, 11);
      if (!symbol) continue;
      out.push({
        address: t.address === null ? null : getAddress(t.address!),
        symbol,
        name: sanitizeLabel(t.name, 64) || symbol,
        decimals: t.decimals!,
        balance: t.balance,
        logo: this.logoUrl(t.logo),
        price: decimalString(t.priceUsd),
        suspicious: t.suspicious === true,
      });
    }
    return out;
  }

  /** Only logos served by our own API are used; anything else is dropped. */
  private logoUrl(url: unknown): string | null {
    if (typeof url !== "string" || url.length > 600) return null;
    return url.startsWith(`${this.baseUrl}/v1/logo?u=`) ? url : null;
  }
}

interface RawToken {
  address?: string | null;
  symbol?: unknown;
  name?: unknown;
  decimals?: number;
  balance?: unknown;
  logo?: unknown;
  priceUsd?: unknown;
  suspicious?: unknown;
}

interface RawTransfer {
  hash?: unknown;
  from?: unknown;
  to?: unknown;
  token?: unknown;
  symbol?: unknown;
  value?: unknown;
  decimals?: unknown;
  timestamp?: unknown;
  suspicious?: unknown;
}

function toRecord(t: RawTransfer, chainId: number, me: string): TxRecord | null {
  if (t.suspicious !== false) return null; // flagged or unknown: keep scams out of the history
  if (typeof t.hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(t.hash)) return null;
  if (!isAddress(t.from) || (t.to !== null && !isAddress(t.to)) || (t.token !== null && !isAddress(t.token))) return null;
  if (typeof t.value !== "string" || !/^\d{1,80}$/.test(t.value)) return null;
  if (typeof t.decimals !== "number" || !Number.isInteger(t.decimals) || t.decimals < 0 || t.decimals > 36) return null;
  const from = getAddress(t.from as string);
  const to = t.to ? getAddress(t.to as string) : "";
  const out = from.toLowerCase() === me;
  const into = to.toLowerCase() === me;
  if (!out && !into) return null;
  return {
    hash: t.hash.toLowerCase(),
    chainId,
    from,
    to,
    direction: out && into ? "self" : out ? "out" : "in",
    token: t.token ? getAddress(t.token as string) : null,
    symbol: sanitizeLabel(t.symbol, 11) || "?",
    decimals: t.decimals,
    value: t.value,
    status: "confirmed",
    timestamp: typeof t.timestamp === "number" && Number.isFinite(t.timestamp) ? t.timestamp : 0,
  };
}

/** A JSON number as a plain decimal string (no exponent), or null. 3.1e-9 -> "0.0000000031". */
export function decimalString(n: unknown): string | null {
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return null;
  if (!/e/i.test(String(n))) return String(n);
  return n.toFixed(20).replace(/0+$/, "").replace(/\.$/, "");
}
