import type { PasskeyAssertion, PasskeyRegistration } from "./crypto/passkey";
import type {
  AcfPrice,
  AcfPriceChanges,
  CoinPrices,
  Contact,
  ContactInput,
  RecentRecipient,
  BtcBalance,
  BtcFeeRates,
  BtcNetworkConfig,
  BtcNetworkId,
  BtcSendQuote,
  BtcSendRequest,
  BtcTx,
  Account,
  Approval,
  ApprovalDecision,
  ConnectedSite,
  ExportedKeys,
  FeeQuote,
  GasOptions,
  MaxSendable,
  PasskeySetupOptions,
  PasskeyUnlockOptions,
  NetworkConfig,
  SendRequest,
  Token,
  TokenBalance,
  TxRecord,
  WalletState,
} from "./types";

/**
 * The only surface the UI (popup, approval window, later the React app and the mobile app)
 * talks to. Everything is JSON-serializable so it works across chrome.runtime messaging.
 *
 * The extension's background proxies exactly these methods (see WALLET_API_METHODS);
 * anything else on the wallet object is not reachable from the UI.
 */
export interface WalletApi {
  getState(): Promise<WalletState>;

  // onboarding
  createWallet(password: string): Promise<{ phrase: string[]; confirmIndexes: number[] }>;
  confirmBackup(answers: { index: number; word: string }[]): Promise<void>;
  /** Backup started at wallet creation and not finished yet (resumable for 30 min, until lock). */
  getPendingBackup(): Promise<{ phrase: string[]; confirmIndexes: number[] } | null>;
  /** "Remind me later": the resumable backup is dropped (use revealPhrase with the password later). */
  dismissPendingBackup(): Promise<void>;
  importWallet(phrase: string, password: string): Promise<void>;

  // lock
  unlock(password: string): Promise<void>;
  lock(): Promise<void>;
  changePassword(oldPassword: string, newPassword: string): Promise<void>;
  /** wallet: 0 = primary recovery phrase (default), 1+ = phrases added with addWallet */
  revealPhrase(password: string, wallet?: number): Promise<string[]>;

  // Touch ID / passkey unlock (WebAuthn PRF). The UI page runs WebAuthn; the wallet verifies.
  beginPasskeySetup(password: string): Promise<PasskeySetupOptions>;
  finishPasskeySetup(input: { registration: PasskeyRegistration; assertion: PasskeyAssertion }): Promise<void>;
  beginPasskeyUnlock(): Promise<PasskeyUnlockOptions>;
  unlockWithPasskey(assertion: PasskeyAssertion): Promise<void>;
  disablePasskeyUnlock(): Promise<void>;

  // Phone biometric unlock. The OS keystore holds a 32-byte secret (base64) behind a fingerprint /
  // Face ID check and hands it over only after one; the wallet wraps a copy of the vault key with it.
  enableDeviceUnlock(password: string, deviceSecret: string): Promise<void>;
  unlockWithDeviceKey(deviceSecret: string): Promise<void>;
  disableDeviceUnlock(): Promise<void>;
  /** Private keys of one account (EVM + Bitcoin WIF); requires the password every time. */
  exportPrivateKeys(address: string, password: string): Promise<ExportedKeys>;
  resetWallet(): Promise<void>;
  /** Forgot password: erase this device's wallet and import `phrase` with a new password (validated first). */
  restoreWallet(phrase: string, password: string): Promise<void>;

  // accounts
  getAccounts(): Promise<Account[]>;
  /** wallet: which recovery phrase to derive from (0 = primary, default) */
  addAccount(wallet?: number): Promise<Account>;
  importPrivateKey(privateKey: string): Promise<Account>;
  /** Adds another recovery phrase as a separate wallet group. */
  addWallet(phrase: string): Promise<Account>;
  renameAccount(address: string, name: string): Promise<void>;
  /** Only for accounts imported by private key. */
  removeAccount(address: string): Promise<void>;
  selectAccount(address: string): Promise<void>;

  // networks
  getNetworks(): Promise<NetworkConfig[]>;
  switchNetwork(chainId: number): Promise<void>;
  addNetwork(config: NetworkConfig): Promise<NetworkConfig>;

  // bitcoin (same recovery phrase, BIP-84 native SegWit, one address per account)
  getBtcNetworks(): Promise<BtcNetworkConfig[]>;
  /** Show a Bitcoin network in the UI; dApps keep using the EVM chain. switchNetwork() goes back to EVM. */
  selectBtcNetwork(id: BtcNetworkId): Promise<void>;
  getBtcBalance(address?: string, network?: BtcNetworkId): Promise<BtcBalance>;
  getBtcActivity(address?: string, network?: BtcNetworkId): Promise<BtcTx[]>;
  getBtcFees(network?: BtcNetworkId): Promise<BtcFeeRates>;
  estimateBtcSend(req: BtcSendRequest): Promise<BtcSendQuote>;
  /** "Max" for Bitcoin: all coins minus the fee at `feeRate`. */
  getBtcMaxSend(req: { from?: string; feeRate: number; network?: BtcNetworkId }): Promise<MaxSendable & { feeSats: string }>;
  sendBtc(req: BtcSendRequest): Promise<{ txid: string }>;

  // assets
  getBalances(address?: string): Promise<TokenBalance[]>;
  getTokens(): Promise<Token[]>;
  importToken(address: string): Promise<Token>;
  removeToken(address: string): Promise<void>;

  // prices
  /** Live ACF price (priceE18 on the Polygon pool), cached ~20 s. */
  getAcfPrice(): Promise<AcfPrice>;
  /** ACF change over rolling 24h / 7d / 1m (archive reads, cached per minute). */
  getAcfPriceChanges(): Promise<AcfPriceChanges>;
  /** USD prices on the current network, keyed by lowercase token address. */
  /** USD prices on the current EVM network: tokens by lowercase address, the native coin as "native". */
  getPrices(): Promise<Record<string, string>>;
  /** ETH, BTC, POL and BNB in USD from Chainlink; a coin is missing if its feed is stale or failed. */
  getCoinPrices(): Promise<CoinPrices>;

  // send / activity
  estimateSend(req: SendRequest): Promise<FeeQuote>;
  /** Low / Market / Aggressive fee levels from recent blocks, plus network status. */
  getGasOptions(chainId?: number): Promise<GasOptions>;
  /** "Max" button: token balance, or native balance minus the network fee. */
  getMaxSendAmount(req: { from?: string; token?: string; chainId?: number }): Promise<MaxSendable>;
  send(req: SendRequest): Promise<{ hash: string }>;
  getActivity(address?: string): Promise<TxRecord[]>;
  refreshPendingTransactions(): Promise<number>;

  // dApp approvals and connections
  getPendingApprovals(): Promise<Approval[]>;
  resolveApproval(id: string, decision: ApprovalDecision): Promise<void>;
  getConnectedSites(): Promise<ConnectedSite[]>;
  // address book
  getContacts(): Promise<Contact[]>;
  /** Creates (no id) or updates (with id) a contact; validates every address for its network. */
  saveContact(input: ContactInput): Promise<Contact>;
  deleteContact(id: string): Promise<void>;
  /** Addresses recently sent to on a network ("eip155:<chainId>" or a Bitcoin network id). */
  getRecentRecipients(network: string): Promise<RecentRecipient[]>;
  disconnectSite(origin: string): Promise<void>;
}

export const WALLET_API_METHODS = [
  "getState",
  "createWallet",
  "confirmBackup",
  "getPendingBackup",
  "dismissPendingBackup",
  "importWallet",
  "unlock",
  "lock",
  "changePassword",
  "revealPhrase",
  "beginPasskeySetup",
  "finishPasskeySetup",
  "beginPasskeyUnlock",
  "unlockWithPasskey",
  "disablePasskeyUnlock",
  "enableDeviceUnlock",
  "unlockWithDeviceKey",
  "disableDeviceUnlock",
  "exportPrivateKeys",
  "resetWallet",
  "restoreWallet",
  "getAccounts",
  "addAccount",
  "importPrivateKey",
  "addWallet",
  "renameAccount",
  "removeAccount",
  "selectAccount",
  "getNetworks",
  "switchNetwork",
  "addNetwork",
  "getBtcNetworks",
  "selectBtcNetwork",
  "getBtcBalance",
  "getBtcActivity",
  "getBtcFees",
  "estimateBtcSend",
  "getBtcMaxSend",
  "sendBtc",
  "getBalances",
  "getTokens",
  "importToken",
  "removeToken",
  "getAcfPrice",
  "getAcfPriceChanges",
  "getPrices",
  "getCoinPrices",
  "estimateSend",
  "getGasOptions",
  "getMaxSendAmount",
  "send",
  "getActivity",
  "refreshPendingTransactions",
  "getPendingApprovals",
  "resolveApproval",
  "getConnectedSites",
  "disconnectSite",
  "getContacts",
  "saveContact",
  "deleteContact",
  "getRecentRecipients",
] as const satisfies readonly (keyof WalletApi)[];

export type WalletApiMethod = (typeof WALLET_API_METHODS)[number];

export function isWalletApiMethod(m: unknown): m is WalletApiMethod {
  return typeof m === "string" && (WALLET_API_METHODS as readonly string[]).includes(m);
}
