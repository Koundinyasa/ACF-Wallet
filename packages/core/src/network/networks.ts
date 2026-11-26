import type { NetworkConfig } from "../types";

/** Deployed at the same address on most EVM chains. */
export const MULTICALL3_ADDRESS = "0xcA11bde05977b3631167028862bE2a173976CA11";

/**
 * Built-in networks. Public RPCs are placeholders for development:
 * in production point rpcUrls at our RPC proxy (Alchemy primary, dRPC fallback).
 *
 * TODO: add the chain where ACF and UniswapACFSwap are deployed (must support EIP-1153).
 */
export const DEFAULT_NETWORKS: NetworkConfig[] = [
  {
    chainId: 1,
    name: "Ethereum",
    rpcUrls: ["https://ethereum-rpc.publicnode.com", "https://eth.llamarpc.com"],
    nativeSymbol: "ETH",
    nativeDecimals: 18,
    explorerUrl: "https://etherscan.io",
    multicall3: MULTICALL3_ADDRESS,
  },
  {
    chainId: 11155111,
    name: "Sepolia",
    rpcUrls: ["https://ethereum-sepolia-rpc.publicnode.com", "https://rpc.sepolia.org"],
    nativeSymbol: "ETH",
    nativeDecimals: 18,
    explorerUrl: "https://sepolia.etherscan.io",
    multicall3: MULTICALL3_ADDRESS,
    testnet: true,
  },
  {
    chainId: 137,
    name: "Polygon",
    rpcUrls: ["https://polygon-bor-rpc.publicnode.com", "https://polygon.drpc.org"],
    nativeSymbol: "POL",
    nativeDecimals: 18,
    explorerUrl: "https://polygonscan.com",
    multicall3: MULTICALL3_ADDRESS,
  },
  {
    chainId: 80002,
    name: "Polygon Amoy",
    rpcUrls: ["https://polygon-amoy-bor-rpc.publicnode.com", "https://polygon-amoy.drpc.org"],
    nativeSymbol: "POL",
    nativeDecimals: 18,
    explorerUrl: "https://amoy.polygonscan.com",
    multicall3: MULTICALL3_ADDRESS,
    testnet: true,
  },
  {
    chainId: 56,
    name: "BNB Chain",
    rpcUrls: ["https://bsc-rpc.publicnode.com", "https://bsc-dataseed.bnbchain.org"],
    nativeSymbol: "BNB",
    nativeDecimals: 18,
    explorerUrl: "https://bscscan.com",
    multicall3: MULTICALL3_ADDRESS,
  },
  {
    chainId: 31337,
    name: "Localhost 8545",
    rpcUrls: ["http://127.0.0.1:8545"],
    nativeSymbol: "ETH",
    nativeDecimals: 18,
    testnet: true,
  },
];

export const DEFAULT_CHAIN_ID = 11155111;

export const toHexChainId = (chainId: number) => `0x${chainId.toString(16)}`;

export function parseChainId(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  if (typeof value === "string") {
    const n = value.startsWith("0x") ? Number.parseInt(value, 16) : Number.parseInt(value, 10);
    return Number.isInteger(n) && n > 0 ? n : null;
  }
  return null;
}
