import { id, zeroPadValue, getAddress, type AbstractProvider } from "ethers";
import type { StorageAdapter } from "../platform";
import type { Token, TxRecord } from "../types";
import { erc20 } from "../tokens/token-controller";

const MAX_RECORDS = 300;
const key = (chainId: number, address: string) => `activity:${chainId}:${address.toLowerCase()}`;

/** Local record of transactions this wallet sent, plus anything merged in from a history source. */
export class ActivityStore {
  constructor(private storage: StorageAdapter) {}

  async list(chainId: number, address: string): Promise<TxRecord[]> {
    const items = (await this.storage.get<TxRecord[]>(key(chainId, address))) ?? [];
    return items.sort((a, b) => b.timestamp - a.timestamp);
  }

  async upsert(record: TxRecord, owner = record.from): Promise<void> {
    const items = await this.list(record.chainId, owner);
    const idx = items.findIndex((r) => r.hash.toLowerCase() === record.hash.toLowerCase() && r.token === record.token);
    if (idx >= 0) items[idx] = { ...items[idx], ...record };
    else items.unshift(record);
    await this.storage.set(key(record.chainId, owner), items.slice(0, MAX_RECORDS));
  }

  /** Adds or updates many records with one read and one write (history pages can hold 100). */
  async merge(chainId: number, owner: string, incoming: TxRecord[]): Promise<TxRecord[]> {
    if (!incoming.length) return this.list(chainId, owner);
    const items = await this.list(chainId, owner);
    const index = new Map(items.map((r, i) => [`${r.hash.toLowerCase()}:${(r.token ?? "").toLowerCase()}`, i]));
    for (const r of incoming) {
      const k = `${r.hash.toLowerCase()}:${(r.token ?? "").toLowerCase()}`;
      const i = index.get(k);
      if (i !== undefined) items[i] = { ...items[i]!, ...r };
      else index.set(k, items.push(r) - 1);
    }
    items.sort((a, b) => b.timestamp - a.timestamp);
    await this.storage.set(key(chainId, owner), items.slice(0, MAX_RECORDS));
    return items.slice(0, MAX_RECORDS);
  }

  async pending(chainId: number, owner: string): Promise<TxRecord[]> {
    return (await this.list(chainId, owner)).filter((r) => r.status === "pending");
  }
}

/**
 * Where full history comes from. In production use the Alchemy Transfers API or our indexer
 * (they also see incoming native-coin transfers, which logs cannot).
 */
export interface HistorySource {
  fetch(params: { chainId: number; address: string; tokens: Token[]; provider: AbstractProvider }): Promise<TxRecord[]>;
}

const TRANSFER_TOPIC = id("Transfer(address,address,uint256)");

/** Dev/test history source: scans ERC-20 Transfer logs for listed tokens over recent blocks. */
export class LogsHistorySource implements HistorySource {
  constructor(private lookbackBlocks = 5_000) {}

  async fetch({ chainId, address, tokens, provider }: Parameters<HistorySource["fetch"]>[0]): Promise<TxRecord[]> {
    if (!tokens.length) return [];
    const latest = await provider.getBlockNumber();
    const fromBlock = Math.max(0, latest - this.lookbackBlocks);
    const padded = zeroPadValue(address, 32);
    const tokenAddrs = tokens.map((t) => t.address);
    const [incoming, outgoing] = await Promise.all([
      provider.getLogs({ address: tokenAddrs, topics: [TRANSFER_TOPIC, null, padded], fromBlock, toBlock: "latest" }),
      provider.getLogs({ address: tokenAddrs, topics: [TRANSFER_TOPIC, padded], fromBlock, toBlock: "latest" }),
    ]);
    const blockTimes = new Map<number, number>();
    const records: TxRecord[] = [];
    for (const log of [...incoming, ...outgoing]) {
      const token = tokens.find((t) => t.address.toLowerCase() === log.address.toLowerCase());
      if (!token) continue;
      const parsed = erc20.parseLog(log);
      if (!parsed) continue;
      const from = getAddress(parsed.args[0] as string);
      const to = getAddress(parsed.args[1] as string);
      if (!blockTimes.has(log.blockNumber)) {
        const block = await provider.getBlock(log.blockNumber);
        blockTimes.set(log.blockNumber, (block?.timestamp ?? 0) * 1000);
      }
      const me = address.toLowerCase();
      records.push({
        hash: log.transactionHash,
        chainId,
        from,
        to,
        direction: from.toLowerCase() === me && to.toLowerCase() === me ? "self" : from.toLowerCase() === me ? "out" : "in",
        token: token.address,
        symbol: token.symbol,
        decimals: token.decimals,
        value: (parsed.args[2] as bigint).toString(),
        status: "confirmed",
        timestamp: blockTimes.get(log.blockNumber) ?? Date.now(),
      });
    }
    return records;
  }
}
