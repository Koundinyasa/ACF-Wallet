import { Contract, Interface, formatUnits, getAddress, isAddress } from "ethers";
import { WalletError } from "../errors";
import type { NetworkController } from "../network/network-controller";
import type { StorageAdapter } from "../platform";
import { ACF_TOKEN } from "../prices/price-controller";
import { sanitizeLabel } from "../sanitize";
import type { Token, TokenBalance } from "../types";

export const ERC20_ABI = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
];
export const erc20 = new Interface(ERC20_ABI);

const multicall = new Interface([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)",
]);

/**
 * USDT and USDC as issued for each chain (checked on-chain). Ethereum: Tether's and Circle's own.
 * Polygon: Circle's native USDC (not the bridged USDC.e) and Tether's USDT0 at the long-standing
 * USDT address. Not on BNB Chain, where neither Tether nor Circle issues them.
 */
export const STABLECOINS: Record<number, Token[]> = {
  1: [
    { chainId: 1, address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", symbol: "USDT", name: "Tether USD", decimals: 6 },
    { chainId: 1, address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", symbol: "USDC", name: "USD Coin", decimals: 6 },
  ],
  137: [
    { chainId: 137, address: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", symbol: "USDT", name: "Tether USD", decimals: 6 },
    { chainId: 137, address: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", symbol: "USDC", name: "USD Coin", decimals: 6 },
  ],
};

/** Tokens shown by default per chain. */
export const DEFAULT_TOKENS: Record<number, Token[]> = {
  1: [...STABLECOINS[1]!],
  137: [ACF_TOKEN, ...STABLECOINS[137]!],
};

const key = (chainId: number) => `tokens:${chainId}`;
/** Tokens the user removed: auto-detection never adds them back. */
const hiddenKey = (chainId: number) => `tokens:hidden:${chainId}`;

export class TokenController {
  constructor(
    private storage: StorageAdapter,
    private networks: NetworkController,
    private defaults: Record<number, Token[]> = DEFAULT_TOKENS,
  ) {}

  async list(chainId = this.networks.chainId): Promise<Token[]> {
    const saved = (await this.storage.get<Token[]>(key(chainId))) ?? [];
    const all = [...(this.defaults[chainId] ?? []), ...saved];
    const seen = new Set<string>();
    return all.filter((t) => !seen.has(t.address.toLowerCase()) && seen.add(t.address.toLowerCase()));
  }

  async find(address: string, chainId = this.networks.chainId): Promise<Token | undefined> {
    return (await this.list(chainId)).find((t) => t.address.toLowerCase() === address.toLowerCase());
  }

  /** Reads metadata from the contract (used by "Import token" and wallet_watchAsset). */
  async lookup(address: string, chainId = this.networks.chainId): Promise<Token> {
    if (!isAddress(address)) throw new WalletError("INVALID_ADDRESS", "Not a valid token address");
    const c = new Contract(address, ERC20_ABI, this.networks.provider(chainId));
    try {
      const [name, symbol, decimals] = await Promise.all([c.name!(), c.symbol!(), c.decimals!()]);
      // Token contracts are untrusted: bound and clean what we will display and compute with.
      const d = Number(decimals);
      const cleanSymbol = sanitizeLabel(symbol, 11);
      if (!Number.isInteger(d) || d < 0 || d > 36 || !cleanSymbol) throw new Error("unusual token metadata");
      return { chainId, address: getAddress(address), name: sanitizeLabel(name, 64) || cleanSymbol, symbol: cleanSymbol, decimals: d };
    } catch {
      throw new WalletError("TOKEN_LOOKUP_FAILED", "Could not read a valid token name, symbol and decimals");
    }
  }

  async import(address: string, chainId = this.networks.chainId): Promise<Token> {
    const existing = await this.find(address, chainId);
    if (existing) return existing;
    const token = await this.lookup(address, chainId);
    const saved = (await this.storage.get<Token[]>(key(chainId))) ?? [];
    await this.storage.set(key(chainId), [...saved, token]);
    // Importing by hand undoes an earlier removal.
    const hidden = await this.hidden(chainId);
    if (hidden.has(token.address.toLowerCase())) {
      hidden.delete(token.address.toLowerCase());
      await this.storage.set(hiddenKey(chainId), [...hidden]);
    }
    return token;
  }

  async remove(address: string, chainId = this.networks.chainId): Promise<void> {
    const saved = (await this.storage.get<Token[]>(key(chainId))) ?? [];
    await this.storage.set(key(chainId), saved.filter((t) => t.address.toLowerCase() !== address.toLowerCase()));
    const hidden = await this.hidden(chainId);
    hidden.add(address.toLowerCase());
    await this.storage.set(hiddenKey(chainId), [...hidden]);
  }

  /**
   * Adds auto-detected tokens (from the PIKS API) to the list, like MetaMask's token detection.
   * Skips tokens already listed and tokens the user removed. Returns the ones added.
   */
  async addDetected(tokens: Token[], chainId = this.networks.chainId): Promise<Token[]> {
    if (!tokens.length) return [];
    const [listed, hidden] = await Promise.all([this.list(chainId), this.hidden(chainId)]);
    const known = new Set(listed.map((t) => t.address.toLowerCase()));
    const added = tokens.filter((t) => {
      const a = t.address.toLowerCase();
      if (known.has(a) || hidden.has(a)) return false;
      known.add(a);
      return true;
    });
    if (added.length) {
      const saved = (await this.storage.get<Token[]>(key(chainId))) ?? [];
      await this.storage.set(key(chainId), [...saved, ...added.map((t) => ({ ...t, chainId }))]);
    }
    return added;
  }

  private async hidden(chainId: number): Promise<Set<string>> {
    return new Set((await this.storage.get<string[]>(hiddenKey(chainId))) ?? []);
  }

  /** Native balance + all listed tokens. Uses Multicall3 when the chain has it, else parallel calls. */
  async balances(owner: string, chainId = this.networks.chainId): Promise<TokenBalance[]> {
    const network = this.networks.get(chainId);
    const provider = this.networks.provider(chainId);
    const tokens = await this.list(chainId);

    const [native, raws] = await Promise.all([
      provider.getBalance(owner),
      network.multicall3 ? this.viaMulticall(owner, tokens, chainId) : this.viaSingleCalls(owner, tokens, chainId),
    ]);

    return [
      {
        address: null,
        symbol: network.nativeSymbol,
        name: network.nativeSymbol,
        decimals: network.nativeDecimals,
        raw: native.toString(),
        formatted: formatUnits(native, network.nativeDecimals),
      },
      ...tokens.map((t, i) => {
        const raw = raws[i] ?? 0n;
        return { address: t.address, symbol: t.symbol, name: t.name, decimals: t.decimals, raw: raw.toString(), formatted: formatUnits(raw, t.decimals) };
      }),
    ];
  }

  private async viaSingleCalls(owner: string, tokens: Token[], chainId: number): Promise<bigint[]> {
    const provider = this.networks.provider(chainId);
    return Promise.all(
      tokens.map(async (t) => {
        try {
          const data = await provider.call({ to: t.address, data: erc20.encodeFunctionData("balanceOf", [owner]) });
          return erc20.decodeFunctionResult("balanceOf", data)[0] as bigint;
        } catch {
          return 0n;
        }
      }),
    );
  }

  private async viaMulticall(owner: string, tokens: Token[], chainId: number): Promise<bigint[]> {
    if (!tokens.length) return [];
    const network = this.networks.get(chainId);
    const provider = this.networks.provider(chainId);
    const calls = tokens.map((t) => ({ target: t.address, allowFailure: true, callData: erc20.encodeFunctionData("balanceOf", [owner]) }));
    try {
      const data = await provider.call({ to: network.multicall3, data: multicall.encodeFunctionData("aggregate3", [calls]) });
      const [results] = multicall.decodeFunctionResult("aggregate3", data) as unknown as [Array<{ success: boolean; returnData: string }>];
      return results.map((r) => (r.success && r.returnData !== "0x" ? (erc20.decodeFunctionResult("balanceOf", r.returnData)[0] as bigint) : 0n));
    } catch {
      return this.viaSingleCalls(owner, tokens, chainId);
    }
  }
}
