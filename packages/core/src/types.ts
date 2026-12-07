/**
 * Shared types. Everything that crosses the UI <-> service-worker boundary is plain JSON:
 * amounts are strings (base units or formatted), never bigint, so they survive chrome messaging.
 */

export type AccountType = "hd" | "imported" | "hardware";

export interface Account {
  address: string;
  name: string;
  type: AccountType;
  /** HD wallet (recovery phrase) number for type "hd": 0 = primary, 1+ = phrases added later */
  wallet?: number;
  /** HD index for type "hd" */
  index?: number;
  /** Full derivation path for HD and hardware accounts */
  path?: string;
  /** Bitcoin native SegWit address per BTC network (HD accounts only; imported keys have none) */
  btc?: Partial<Record<BtcNetworkId, string>>;
}

export type BtcNetworkId = "btc" | "btc-testnet4";

/** Keys of one account, revealed only after the password is re-entered. */
export interface ExportedKeys {
  address: string;
  /** 0x-prefixed hex private key, valid on every EVM network (Ethereum, Polygon, BNB...) */
  evm: string;
  /** Bitcoin private keys in WIF, per network (accounts from a recovery phrase only) */
  btc?: Partial<Record<BtcNetworkId, string>>;
}

export interface BtcNetworkConfig {
  id: BtcNetworkId;
  name: string;
  symbol: string;
  decimals: number;
  /** BIP-44 coin type: 0 = Bitcoin mainnet, 1 = test networks */
  coinType: number;
  /** Esplora-compatible API base, e.g. https://mempool.space/api */
  apiUrl: string;
  explorerUrl: string;
  testnet?: boolean;
}

export interface BtcBalance {
  network: BtcNetworkId;
  address: string;
  symbol: string;
  /** satoshis, decimal strings */
  confirmed: string;
  unconfirmed: string;
  total: string;
  /** total in BTC, e.g. "0.0015" */
  formatted: string;
}

/** sat/vB */
export interface BtcFeeRates {
  slow: number;
  normal: number;
  fast: number;
}

export interface BtcTx {
  txid: string;
  network: BtcNetworkId;
  direction: "in" | "out" | "self";
  /** satoshis moved (positive) */
  value: string;
  fee: string;
  counterparty: string;
  status: "pending" | "confirmed";
  /** ms since epoch */
  timestamp: number;
}

export interface BtcSendRequest {
  /** EVM address of the account (its paired BTC address is used); defaults to the selected account */
  from?: string;
  to: string;
  /** BTC, e.g. "0.0005" (ignored when max is true) */
  amount: string;
  /** Send every coin of the account minus the fee (no change output). */
  max?: boolean;
  /** sat/vB */
  feeRate: number;
  network?: BtcNetworkId;
}

export interface BtcSendQuote {
  network: BtcNetworkId;
  from: string;
  to: string;
  amountSats: string;
  feeSats: string;
  feeRate: number;
  vsize: number;
  /** amount in BTC */
  amountFormatted: string;
  /** amount + fee in BTC */
  totalFormatted: string;
  feeFormatted: string;
}

export interface NetworkConfig {
  chainId: number;
  name: string;
  /** First URL is primary, the rest are fallbacks, tried in order. */
  rpcUrls: string[];
  nativeSymbol: string;
  nativeDecimals: number;
  explorerUrl?: string;
  /** Multicall3 address; omit if the chain has none (balances fall back to single calls). */
  multicall3?: string;
  testnet?: boolean;
  custom?: boolean;
}

export interface Token {
  chainId: number;
  address: string;
  symbol: string;
  name: string;
  decimals: number;
}

export interface TokenBalance {
  /** null for the native coin */
  address: string | null;
  symbol: string;
  name: string;
  decimals: number;
  /** base units as decimal string */
  raw: string;
  /** human readable, e.g. "12.5" */
  formatted: string;
  /** Token logo from the PIKS API (an image URL on our server), when it has one. */
  logo?: string;
}

export interface SendRequest {
  from: string;
  to: string;
  /** human-readable amount, e.g. "0.25" (ignored when max is true) */
  amount: string;
  /** Send everything: full token balance, or native balance minus the reserved network fee. */
  max?: boolean;
  /** Fee chosen on the review screen (a level from getGasOptions, or Advanced). Signed as given. */
  gas?: GasOverride;
  /** ERC-20 contract address; omit for the native coin */
  token?: string;
  chainId?: number;
}

export interface FeeQuote {
  gasLimit: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
  /** gasLimit * maxFeePerGas, in wei */
  maxFeeWei: string;
  /** formatted in the native coin */
  maxFeeFormatted: string;
  /** likely fee at current gas prices (without the gas-limit safety margin), formatted in the native coin */
  estimatedFeeFormatted?: string;
  /** amount that will be sent, formatted (set for max sends, where it is computed) */
  amount?: string;
}

export type GasLevel = "low" | "market" | "aggressive";

export interface GasLevelOption {
  /** wei, decimal strings */
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
  /** set on legacy (non EIP-1559) chains */
  gasPrice?: string;
  minWaitSec: number;
  maxWaitSec: number;
}

/** Fee levels + network status for the "Edit network fee" sheet. */
export interface GasOptions {
  chainId: number;
  eip1559: boolean;
  /** next block's base fee, wei ("0" on legacy chains) */
  baseFee: string;
  levels: Record<GasLevel, GasLevelOption>;
  /** from how full recent blocks were */
  status: "quiet" | "stable" | "busy";
  blockTimeSec: number;
}

/** Explicit fee for a send (wei / gas units as decimal strings). */
export interface GasOverride {
  maxFeePerGas?: string;
  maxPriorityFeePerGas?: string;
  gasPrice?: string;
  gasLimit?: string;
}

/** Result of "Max": the most that can be sent right now. */
export interface MaxSendable {
  /** human-readable, e.g. "1.234" */
  amount: string;
  /** base units */
  raw: string;
  symbol: string;
}

export type TxStatus = "pending" | "confirmed" | "failed" | "dropped";

export interface TxRecord {
  hash: string;
  chainId: number;
  from: string;
  to: string;
  direction: "out" | "in" | "self";
  /** null = native coin */
  token: string | null;
  symbol: string;
  decimals: number;
  /** base units */
  value: string;
  status: TxStatus;
  nonce?: number;
  /** ms since epoch */
  timestamp: number;
  origin?: string;
  /**
   * What the transaction did, for the activity list (like MetaMask). Missing (older records and
   * plain history): "receive" for incoming, else "send".
   */
  kind?: TxKind;
  /** kind "approve": the token whose spending cap was set. */
  approvedToken?: { address: string; symbol: string };
}

export type TxKind = "send" | "receive" | "approve" | "contract";

export type ApprovalType =
  | "connect"
  | "sign_message"
  | "sign_typed_data"
  | "send_transaction"
  | "switch_chain"
  | "add_chain"
  | "watch_asset";

export interface Approval {
  id: string;
  origin: string;
  type: ApprovalType;
  params: Record<string, unknown>;
  createdAt: number;
}

export interface ApprovalDecision {
  approved: boolean;
  /** e.g. { accounts: [...] } for "connect" */
  data?: Record<string, unknown>;
}

export interface ConnectedSite {
  origin: string;
  accounts: string[];
  connectedAt: number;
}

/** Live ACF price from the ACF pool on Polygon. `price` is a decimal string in the quote token (AUSD, ~1 USD). */
export interface AcfPrice {
  symbol: string;
  quote: string;
  price: string;
  priceE18: string;
  chainId: number;
  pool: string;
  token: string;
  /** ms since epoch when it was read from the chain */
  updatedAt: number;
}

export type PriceWindow = "24h" | "7d" | "1m";

/** Price change over one rolling window, read from the pool at a past block. */
export interface PriceChange {
  window: PriceWindow;
  seconds: number;
  /** unix seconds: start of the window (asOf - seconds) */
  from: number;
  /** true when the pool is younger than the window; then = the launch price */
  sinceLaunch: boolean;
  /** block whose state gave `then` (last block at or before `from`, or the launch block) */
  block: number;
  blockTime: number;
  then: string;
  thenE18: string;
  /** percent with 2 decimals, e.g. "0.13", "-1.20" */
  changePct: string;
}

export interface AcfPriceChanges {
  /** live price used for the change */
  now: string;
  /** unix seconds: latest block time rounded down to the minute (same for every wallet that minute) */
  asOf: number;
  latestBlock: number;
  launch: { block: number; timestamp: number };
  windows: Record<PriceWindow, PriceChange>;
}

export interface WalletState {
  initialized: boolean;
  unlocked: boolean;
  backedUp: boolean;
  /** EVM chain dApps see (always set, also while Bitcoin is shown in the UI) */
  chainId: number;
  selectedAddress: string | null;
  /** Bitcoin network shown in the UI, or null when an EVM network is shown */
  btcNetwork: BtcNetworkId | null;
  /** Touch ID / passkey unlock is set up for this wallet */
  passkeyUnlock: boolean;
  /** Look up contract calls on Sourcify / 4byte to show what a transaction does (default on). */
  decodeContractCalls: boolean;
}

/** Options for navigator.credentials.create() + the follow-up get() when turning on passkey unlock. */
export interface PasskeySetupOptions {
  rpName: string;
  userName: string;
  /** base64url */
  userId: string;
  createChallenge: string;
  getChallenge: string;
  prfSalt: string;
}

/** Options for navigator.credentials.get() when unlocking with the passkey. */
export interface PasskeyUnlockOptions {
  challenge: string;
  credentialId: string;
  prfSalt: string;
}

export interface Eip1193Request {
  method: string;
  params?: unknown[] | Record<string, unknown>;
}

export type WalletEvent =
  | { type: "stateChanged"; state: WalletState }
  | { type: "approvalsChanged"; count: number }
  | { type: "approvalRequested"; approval: Approval }
  | { type: "accountsChanged"; origin: string; accounts: string[] }
  | { type: "chainChanged"; chainId: string };

// ---------------------------------------------------------------- address book

/** Network of a saved address: "eip155:<chainId>" for EVM networks, or a Bitcoin network id. */
export type AddressNetwork = `eip155:${number}` | BtcNetworkId;

export interface ContactAddress {
  network: AddressNetwork;
  /** EVM: checksummed. Bitcoin: as validated for that network. */
  address: string;
  /** Optional note, e.g. "Binance deposit". */
  label: string;
}

export interface Contact {
  id: string;
  name: string;
  addresses: ContactAddress[];
  updatedAt: number;
}

/** What the UI sends to create (no id) or update (with id) a contact. */
export interface ContactInput {
  id?: string;
  name: string;
  addresses: { network: string; address: string; label?: string }[];
}

/** An address this wallet sent to recently on a network. */
export interface RecentRecipient {
  address: string;
  /** ms since epoch of the latest send */
  timestamp: number;
}

// ---------------------------------------------------------------- coin prices (Chainlink)

/** Coins with a Chainlink USD price. */
export type CoinSymbol = "ETH" | "BTC" | "POL" | "BNB";

export interface CoinPrice {
  symbol: CoinSymbol;
  /** USD per coin, as a decimal string (never a float). */
  price: string;
  /** When the feed last updated, ms since epoch (from the feed, not the wallet's clock). */
  updatedAt: number;
  source: "chainlink";
}

export type CoinPrices = Partial<Record<CoinSymbol, CoinPrice>>;

/** One decoded input of a contract call (values are display strings). */
export interface DecodedParam {
  name: string;
  /** Solidity type, e.g. "uint256", "address", "tuple" */
  type: string;
  value: string;
  /** NatSpec description from the verified source, if any */
  description?: string;
  /** Members of a tuple or items of an array */
  children?: DecodedParam[];
}

/** A contract call decoded for the confirm screen. */
export interface DecodedCall {
  name: string;
  /** NatSpec notice/details from the verified source, if any */
  description?: string;
  params: DecodedParam[];
  /** "sourcify": verified ABI with real input names; "4byte": function name only, unverified */
  source: "sourcify" | "4byte";
}
