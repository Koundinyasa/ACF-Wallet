import { formatUnits } from "ethers";
import { WalletError } from "../errors";
import type { BtcBalance, BtcFeeRates, BtcNetworkConfig, BtcTx } from "../types";
import type { Utxo } from "./bitcoin";

type Fetch = (input: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

interface EsploraAddress {
  chain_stats: { funded_txo_sum: number; spent_txo_sum: number };
  mempool_stats: { funded_txo_sum: number; spent_txo_sum: number };
}

interface EsploraTx {
  txid: string;
  fee?: number;
  status: { confirmed: boolean; block_time?: number };
  vin: { prevout?: { scriptpubkey_address?: string; value: number } | null }[];
  vout: { scriptpubkey_address?: string; value: number }[];
}

/**
 * Read/broadcast side of Bitcoin, over an Esplora-compatible HTTP API (mempool.space).
 * No keys here: signing happens in the keyring/bitcoin.ts, this only moves public data.
 */
export class BitcoinController {
  constructor(private fetchFn: Fetch = (url, init) => fetch(url, init)) {}

  private async get<T>(n: BtcNetworkConfig, path: string): Promise<T> {
    const res = await this.fetchFn(`${n.apiUrl}${path}`);
    const body = await res.text();
    if (!res.ok) throw new WalletError("NETWORK_ERROR", `${n.name} API error ${res.status}: ${body.slice(0, 120)}`);
    return JSON.parse(body) as T;
  }

  async balance(n: BtcNetworkConfig, address: string): Promise<BtcBalance> {
    const a = await this.get<EsploraAddress>(n, `/address/${address}`);
    const confirmed = BigInt(a.chain_stats.funded_txo_sum - a.chain_stats.spent_txo_sum);
    const unconfirmed = BigInt(a.mempool_stats.funded_txo_sum - a.mempool_stats.spent_txo_sum);
    const total = confirmed + unconfirmed;
    return {
      network: n.id,
      address,
      symbol: n.symbol,
      confirmed: confirmed.toString(),
      unconfirmed: unconfirmed.toString(),
      total: total.toString(),
      formatted: formatUnits(total, n.decimals),
    };
  }

  async utxos(n: BtcNetworkConfig, address: string): Promise<Utxo[]> {
    const list = await this.get<{ txid: string; vout: number; value: number; status: { confirmed: boolean } }[]>(
      n,
      `/address/${address}/utxo`,
    );
    return list.map((u) => ({ txid: u.txid, vout: u.vout, value: u.value, confirmed: u.status.confirmed }));
  }

  /** sat/vB for slow / normal / fast, from mempool.space's recommendation. Never below 1. */
  async fees(n: BtcNetworkConfig): Promise<BtcFeeRates> {
    const f = await this.get<{ fastestFee: number; halfHourFee: number; hourFee: number; economyFee: number }>(n, "/v1/fees/recommended");
    const r = (v: number) => Math.max(1, Math.ceil(v));
    return { slow: r(f.hourFee), normal: r(f.halfHourFee), fast: r(f.fastestFee) };
  }

  /** Latest transactions touching `address` (incoming too), with this address's net effect. */
  async history(n: BtcNetworkConfig, address: string): Promise<BtcTx[]> {
    const txs = await this.get<EsploraTx[]>(n, `/address/${address}/txs`);
    return txs.map((t) => {
      const spent = t.vin.reduce((s, i) => s + (i.prevout?.scriptpubkey_address === address ? i.prevout.value : 0), 0);
      const received = t.vout.reduce((s, o) => s + (o.scriptpubkey_address === address ? o.value : 0), 0);
      // Value paid to anyone else (data outputs like OP_RETURN carry 0 and do not count as a payment).
      const toOthers = t.vout.reduce((s, o) => s + (o.scriptpubkey_address !== address ? o.value : 0), 0);
      const direction: BtcTx["direction"] = spent === 0 ? "in" : toOthers === 0 ? "self" : "out";
      const counterparty =
        direction === "in"
          ? (t.vin.find((i) => i.prevout?.scriptpubkey_address)?.prevout?.scriptpubkey_address ?? "")
          : direction === "out"
            ? (t.vout.find((o) => o.scriptpubkey_address && o.scriptpubkey_address !== address && o.value > 0)?.scriptpubkey_address ?? "")
            : address;
      // If someone else also funded this tx (coinjoin / batched payments), the amounts to others and
      // the fee are not all ours: use our balance change instead.
      const soleFunder = t.vin.every((i) => i.prevout?.scriptpubkey_address === address);
      const ourLoss = Math.max(0, spent - received);
      return {
        txid: t.txid,
        network: n.id,
        direction,
        // in: what we received; out: what we paid to others (fee separate); self: only the fee.
        value: String(
          direction === "in" ? received : !soleFunder ? ourLoss : direction === "out" ? toOthers : (t.fee ?? ourLoss),
        ),
        fee: String(t.fee ?? 0),
        counterparty,
        status: t.status.confirmed ? "confirmed" : "pending",
        timestamp: (t.status.block_time ?? Math.floor(Date.now() / 1000)) * 1000,
      };
    });
  }

  /** Broadcasts a signed transaction; returns its txid. */
  async broadcast(n: BtcNetworkConfig, hex: string): Promise<string> {
    const res = await this.fetchFn(`${n.apiUrl}/tx`, { method: "POST", body: hex, headers: { "content-type": "text/plain" } });
    const body = (await res.text()).trim();
    if (!res.ok) throw new WalletError("NETWORK_ERROR", `Broadcast rejected: ${body.slice(0, 200)}`);
    return body;
  }
}
