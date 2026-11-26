import { FallbackProvider, JsonRpcProvider, Network, type AbstractProvider } from "ethers";
import { WalletError, rpcErrors } from "../errors";
import type { StorageAdapter } from "../platform";
import type { NetworkConfig } from "../types";
import { DEFAULT_CHAIN_ID, DEFAULT_NETWORKS } from "./networks";

const KEY_CUSTOM = "networks:custom";
const KEY_CURRENT = "networks:current";

/**
 * Network list, current chain and providers.
 *  - provider(): ethers FallbackProvider over all rpcUrls, for high-level calls
 *  - rpcSend(): raw JSON-RPC passthrough for dApp read calls, tries each URL in order
 */
export class NetworkController {
  private providers = new Map<number, AbstractProvider>();
  private rawProviders = new Map<number, JsonRpcProvider[]>();
  private currentChainId = DEFAULT_CHAIN_ID;
  private custom: NetworkConfig[] = [];

  constructor(
    private storage: StorageAdapter,
    private builtIn: NetworkConfig[] = DEFAULT_NETWORKS,
    defaultChainId = DEFAULT_CHAIN_ID,
  ) {
    this.currentChainId = defaultChainId;
  }

  async load(): Promise<void> {
    this.custom = (await this.storage.get<NetworkConfig[]>(KEY_CUSTOM)) ?? [];
    const saved = await this.storage.get<number>(KEY_CURRENT);
    if (saved && this.find(saved)) this.currentChainId = saved;
  }

  list(): NetworkConfig[] {
    return [...this.builtIn, ...this.custom];
  }

  find(chainId: number): NetworkConfig | undefined {
    return this.list().find((n) => n.chainId === chainId);
  }

  get(chainId = this.currentChainId): NetworkConfig {
    const n = this.find(chainId);
    if (!n) throw new WalletError("UNKNOWN_NETWORK", `Unknown network ${chainId}`);
    return n;
  }

  get chainId(): number {
    return this.currentChainId;
  }

  async switchTo(chainId: number): Promise<NetworkConfig> {
    const n = this.get(chainId);
    this.currentChainId = chainId;
    await this.storage.set(KEY_CURRENT, chainId);
    return n;
  }

  async add(config: NetworkConfig): Promise<NetworkConfig> {
    if (!config.rpcUrls.length) throw new WalletError("UNKNOWN_NETWORK", "At least one RPC URL is required");
    // Verify the RPC really serves this chain before saving it.
    const probe = new JsonRpcProvider(config.rpcUrls[0], undefined, { staticNetwork: true, batchMaxCount: 1 });
    try {
      const remote = Number.parseInt(await probe.send("eth_chainId", []), 16);
      if (remote !== config.chainId) {
        throw new WalletError("UNKNOWN_NETWORK", `RPC returned chain ${remote}, expected ${config.chainId}`);
      }
    } finally {
      probe.destroy();
    }
    const saved: NetworkConfig = { ...config, custom: true };
    this.custom = [...this.custom.filter((n) => n.chainId !== config.chainId), saved];
    this.providers.delete(config.chainId);
    this.rawProviders.delete(config.chainId);
    await this.storage.set(KEY_CUSTOM, this.custom);
    return saved;
  }

  provider(chainId = this.currentChainId): AbstractProvider {
    const cached = this.providers.get(chainId);
    if (cached) return cached;
    const config = this.get(chainId);
    const raw = this.raw(chainId);
    const provider =
      raw.length === 1
        ? (raw[0] as JsonRpcProvider)
        : new FallbackProvider(
            raw.map((p, i) => ({ provider: p, priority: i + 1, weight: 1, stallTimeout: 1500 })),
            Network.from(config.chainId),
            { quorum: 1 },
          );
    this.providers.set(chainId, provider);
    return provider;
  }

  /** Raw JSON-RPC with failover, used for dApp passthrough calls. */
  async rpcSend(method: string, params: unknown[], chainId = this.currentChainId): Promise<unknown> {
    let lastError: unknown;
    for (const p of this.raw(chainId)) {
      try {
        return await p.send(method, params);
      } catch (err) {
        lastError = err;
        // JSON-RPC errors from a healthy node (e.g. execution reverted) should not be retried.
        if (isNodeError(err)) throw err;
      }
    }
    throw rpcErrors.internal(`All RPC endpoints failed: ${String((lastError as Error)?.message ?? lastError)}`);
  }

  destroy() {
    for (const list of this.rawProviders.values()) list.forEach((p) => p.destroy());
    this.providers.clear();
    this.rawProviders.clear();
  }

  private raw(chainId: number): JsonRpcProvider[] {
    const cached = this.rawProviders.get(chainId);
    if (cached) return cached;
    const config = this.get(chainId);
    const network = Network.from(config.chainId);
    const list = config.rpcUrls.map((url) => {
      // cacheTimeout -1: a wallet must never act on a cached nonce, balance or block number.
      const p = new JsonRpcProvider(url, network, { staticNetwork: network, cacheTimeout: -1 });
      p.pollingInterval = config.chainId === 31337 ? 500 : 4000;
      return p;
    });
    this.rawProviders.set(chainId, list);
    return list;
  }
}

function isNodeError(err: unknown): boolean {
  const e = err as { code?: string; error?: { code?: number } };
  return e?.code === "CALL_EXCEPTION" || typeof e?.error?.code === "number";
}
