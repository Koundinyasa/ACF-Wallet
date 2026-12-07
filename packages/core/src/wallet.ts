import { decodeBase64, encodeBase64, formatUnits, getAddress, isAddress, parseUnits } from "ethers";
import { BTC_NETWORKS, assertBtcAddress, btcNetwork, planBtcSend, planBtcSweep, signBtcSend } from "./btc/bitcoin";
import { BitcoinController } from "./btc/bitcoin-controller";
import type { WalletApi } from "./api";
import { ActivityStore, type HistorySource } from "./activity/activity-store";
import { ApprovalQueue } from "./approvals/approval-queue";
import { AddressBook } from "./contacts/address-book";
import {
  PASSKEY_CHALLENGE_TTL_MS,
  b64urlToBytes,
  bytesToB64url,
  derivePasskeyKey,
  verifyAssertion,
  verifyClientData,
  type PasskeyAssertion,
  type PasskeyRegistration,
} from "./crypto/passkey";
import {
  DEFAULT_PBKDF2_ITERATIONS,
  createVault,
  decryptWithVek,
  openVault,
  openWithKey,
  randomBytes,
  rewrapVek,
  sealWithKey,
  updateVaultData,
  type VaultBlob,
} from "./crypto/vault";
import { WalletError } from "./errors";
import { Keyring, type KeyringSecrets } from "./keyring/keyring";
import { generatePhrase, isValidPhrase, normalizePhrase, pickConfirmationIndexes } from "./keyring/mnemonic";
import { NetworkController } from "./network/network-controller";
import { DEFAULT_CHAIN_ID, DEFAULT_NETWORKS, toHexChainId } from "./network/networks";
import { PermissionController } from "./permissions/permission-controller";
import { NATIVE_PRICE_KEY, PriceController } from "./prices/price-controller";
import { ArchiveRpc, PriceHistory } from "./prices/price-history";
import type { Platform } from "./platform";
import { handleRpcRequest } from "./rpc/rpc-handler";
import { TokenController, DEFAULT_TOKENS } from "./tokens/token-controller";
import { TransactionController } from "./tx/transaction-controller";
import { TransactionDecoder } from "./tx/decode";
import type { MarketToken, PiksApi } from "./indexer/piks-api";
import type {
  DecodedCall,
  AcfPrice,
  AddressNetwork,
  CoinPrices,
  Contact,
  ContactInput,
  RecentRecipient,
  AcfPriceChanges,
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
  Eip1193Request,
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
  WalletEvent,
  WalletState,
} from "./types";

export interface WalletOptions {
  /** Lower only in tests. */
  pbkdf2Iterations?: number;
  networks?: NetworkConfig[];
  defaultChainId?: number;
  defaultTokens?: Record<number, Token[]>;
  /** Full tx history (Alchemy Transfers API / our indexer). Optional. */
  historySource?: HistorySource;
  minPasswordLength?: number;
  /** Polygon RPCs with historical state for 24h/7d/1m price changes. Default: free public archive gateway. */
  archiveRpcUrls?: string[];
  /** Bitcoin networks (Esplora APIs). Default: Bitcoin + Testnet4 on mempool.space. */
  btcNetworks?: BtcNetworkConfig[];
  /** Override the HTTP client used for Bitcoin APIs (tests). */
  btcFetch?: ConstructorParameters<typeof BitcoinController>[0];
  /**
   * PIKS API (our server in front of Alchemy): full history, auto-detected tokens, logos and prices
   * for any token. Optional: without it the wallet works from the blockchain alone.
   */
  piksApi?: PiksApi;
  /** Override the HTTP client used for Sourcify / 4byte lookups (tests). */
  decodeFetch?: ConstructorParameters<typeof TransactionDecoder>[0];
  /**
   * Passkey (Touch ID) unlock. rpId/origin of the UI pages that run WebAuthn; for an extension:
   * rpId = extension id, origin = chrome-extension://<id>. Omit to disable the feature.
   */
  passkey?: { rpId: string; origin: string };
}

interface Meta {
  backedUp: boolean;
  selectedAddress: string | null;
  /** Custom account names by lowercase address. Not secret, so kept outside the vault. */
  names?: Record<string, string>;
  /** Bitcoin network shown in the UI (null = the EVM network is shown). */
  btcNetwork?: BtcNetworkId | null;
  /** Wrong-password counter and lockout (slows down password guessing in the UI). */
  passwordFailures?: number;
  lockoutUntil?: number;
  /** false = never look up contract calls on Sourcify / 4byte (undefined = on). */
  decodeContractCalls?: boolean;
}

/** After this many wrong passwords in a row, each further try waits longer (30 s, 60 s, ... 15 min). */
const FREE_PASSWORD_ATTEMPTS = 5;
const MAX_LOCKOUT_MS = 15 * 60_000;
/** Refuse absurd Bitcoin fee rates (a broken or malicious fee API); real peaks are far lower. */
const MAX_BTC_FEE_RATE = 2_000;

/** How long a just-created wallet's backup can be resumed without the password. */
const PENDING_BACKUP_TTL_MS = 30 * 60_000;

const K = {
  vault: "vault",
  meta: "meta",
  sessionVek: "session:vek",
};

/**
 * The wallet. One instance lives in the extension's service worker (or the mobile app).
 * UI code talks to it only through WalletApi; dApps only through request().
 */
export class AcfWallet implements WalletApi {
  readonly networks: NetworkController;
  readonly tokens: TokenController;
  readonly activity: ActivityStore;
  readonly tx: TransactionController;
  readonly permissions: PermissionController;
  readonly addressBook: AddressBook;
  readonly prices: PriceController;
  readonly priceHistory: PriceHistory;
  readonly bitcoin: BitcoinController;
  private decoder: TransactionDecoder;
  /** Last PIKS API token answer per "chainId:owner" (logos and prices for the screens). */
  private market = new Map<string, MarketToken[]>();
  private readonly btcNetworks: BtcNetworkConfig[];
  readonly approvals = new ApprovalQueue();

  private keyring: Keyring | null = null;
  private vek: Uint8Array | null = null;
  private vault: VaultBlob | null = null;
  private meta: Meta = { backedUp: false, selectedAddress: null };
  /** Phrase kept only between createWallet() and confirmBackup() for verification. */
  private pendingBackup: { confirmIndexes: number[]; createdAt: number } | null = null;
  private listeners = new Set<(e: WalletEvent) => void>();
  /** Single-use WebAuthn challenges we issued, with their purpose and expiry. */
  private passkeyChallenges = new Map<string, { kind: "setup-create" | "setup-get" | "unlock"; expires: number; prfSalt?: string; pair?: string }>();
  private readonly iterations: number;
  private readonly minPasswordLength: number;

  private constructor(
    private platform: Platform,
    private options: WalletOptions,
  ) {
    this.iterations = options.pbkdf2Iterations ?? DEFAULT_PBKDF2_ITERATIONS;
    this.minPasswordLength = options.minPasswordLength ?? 8;
    this.networks = new NetworkController(
      platform.persistent,
      options.networks ?? DEFAULT_NETWORKS,
      options.defaultChainId ?? DEFAULT_CHAIN_ID,
    );
    this.tokens = new TokenController(platform.persistent, this.networks, options.defaultTokens ?? DEFAULT_TOKENS);
    this.activity = new ActivityStore(platform.persistent);
    this.tx = new TransactionController(this.networks, this.tokens, this.activity);
    this.permissions = new PermissionController(platform.persistent);
    this.addressBook = new AddressBook(platform.persistent);
    this.prices = new PriceController((chainId) => this.networks.provider(chainId));
    this.priceHistory = new PriceHistory(ArchiveRpc.fromUrls(options.archiveRpcUrls), () => this.prices.acfPrice());
    this.bitcoin = new BitcoinController(options.btcFetch);
    this.decoder = new TransactionDecoder(options.decodeFetch);
    this.btcNetworks = options.btcNetworks ?? BTC_NETWORKS;

    this.approvals.onChange((e) => {
      if (e.kind === "added") this.emit({ type: "approvalRequested", approval: e.approval });
      else this.emit({ type: "approvalsChanged", count: this.approvals.list().length });
    });
  }

  /** Creates the wallet and restores an unlocked session if the service worker was restarted. */
  static async create(platform: Platform, options: WalletOptions = {}): Promise<AcfWallet> {
    const w = new AcfWallet(platform, options);
    await w.load();
    return w;
  }

  private async load() {
    await Promise.all([this.networks.load(), this.permissions.load()]);
    this.vault = (await this.platform.persistent.get<VaultBlob>(K.vault)) ?? null;
    this.meta = (await this.platform.persistent.get<Meta>(K.meta)) ?? this.meta;
    const vekB64 = await this.platform.session.get<string>(K.sessionVek);
    if (this.vault && vekB64) {
      try {
        const vek = decodeBase64(vekB64);
        this.keyring = new Keyring(await decryptWithVek<KeyringSecrets>(this.vault, vek));
        this.vek = vek;
      } catch {
        await this.platform.session.remove(K.sessionVek);
      }
    }
  }

  // ---------------------------------------------------------------- events

  on(listener: (e: WalletEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(e: WalletEvent) {
    for (const l of this.listeners) l(e);
  }

  private async emitState() {
    this.emit({ type: "stateChanged", state: await this.getState() });
  }

  /** Tells every connected site which accounts it can now see (empty when locked). */
  emitAccountsToSites() {
    for (const site of this.permissions.list()) {
      this.emit({ type: "accountsChanged", origin: site.origin, accounts: this.visibleAccounts(site.origin) });
    }
  }

  // ---------------------------------------------------------------- state

  async getState(): Promise<WalletState> {
    return {
      initialized: this.vault !== null,
      unlocked: this.keyring !== null,
      backedUp: this.meta.backedUp,
      chainId: this.networks.chainId,
      selectedAddress: this.keyring ? this.meta.selectedAddress : null,
      btcNetwork: this.meta.btcNetwork ?? null,
      passkeyUnlock: !!this.vault?.passkey,
      decodeContractCalls: this.meta.decodeContractCalls !== false,
    };
  }

  isUnlocked(): boolean {
    return this.keyring !== null;
  }

  /** @internal used by the RPC handler */
  requireKeyring(): Keyring {
    if (!this.keyring) throw new WalletError("LOCKED", "Wallet is locked");
    return this.keyring;
  }

  /** @internal accounts a site may see, selected account first. [] when locked. */
  visibleAccounts(origin: string): string[] {
    if (!this.keyring) return [];
    const permitted = this.permissions.accounts(origin).filter((a) => this.keyring!.has(a));
    const selected = this.meta.selectedAddress;
    if (selected && permitted.some((a) => a.toLowerCase() === selected.toLowerCase())) {
      return [selected, ...permitted.filter((a) => a.toLowerCase() !== selected.toLowerCase())];
    }
    return permitted;
  }

  // ---------------------------------------------------------------- onboarding

  async createWallet(password: string): Promise<{ phrase: string[]; confirmIndexes: number[] }> {
    if (this.vault) throw new WalletError("ALREADY_INITIALIZED", "A wallet already exists");
    this.checkPassword(password);
    const phrase = generatePhrase();
    await this.initVault(Keyring.fromNewPhrase(phrase), password, false);
    const words = phrase.split(" ");
    const confirmIndexes = pickConfirmationIndexes(words.length, 4);
    this.pendingBackup = { confirmIndexes, createdAt: Date.now() };
    return { phrase: words, confirmIndexes };
  }

  async confirmBackup(answers: { index: number; word: string }[]): Promise<void> {
    const keyring = this.requireKeyring();
    const words = keyring.phrase?.split(" ") ?? [];
    const required = this.pendingBackup?.confirmIndexes ?? [];
    const ok =
      answers.length >= Math.min(4, words.length) &&
      required.every((i) => answers.some((a) => a.index === i)) &&
      answers.every((a) => words[a.index] === a.word.trim().toLowerCase());
    if (!ok) throw new WalletError("BACKUP_MISMATCH", "The words do not match your recovery phrase");
    this.pendingBackup = null;
    this.meta.backedUp = true;
    await this.saveMeta();
    await this.emitState();
  }

  /**
   * The backup the user started right after creating the wallet, so a reopened popup can
   * continue it (like MetaMask's onboarding). Only while that backup is unfinished, the wallet
   * is still unlocked, within 30 minutes, and not dismissed ("Remind me later"). Later backups
   * go through revealPhrase(password).
   */
  async getPendingBackup(): Promise<{ phrase: string[]; confirmIndexes: number[] } | null> {
    const p = this.pendingBackup;
    if (!p || !this.keyring || this.meta.backedUp) return null;
    if (Date.now() - p.createdAt > PENDING_BACKUP_TTL_MS) {
      this.pendingBackup = null;
      return null;
    }
    const phrase = this.keyring.phrase;
    return phrase ? { phrase: phrase.split(" "), confirmIndexes: [...p.confirmIndexes] } : null;
  }

  /** "Remind me later": stop offering the in-progress backup without a password. */
  async dismissPendingBackup(): Promise<void> {
    this.pendingBackup = null;
  }

  async importWallet(phrase: string, password: string): Promise<void> {
    if (this.vault) throw new WalletError("ALREADY_INITIALIZED", "A wallet already exists. Reset it first.");
    this.checkPassword(password);
    if (!isValidPhrase(phrase)) throw new WalletError("INVALID_PHRASE", "Invalid recovery phrase");
    await this.initVault(Keyring.fromNewPhrase(normalizePhrase(phrase)), password, true);
  }

  private async initVault(keyring: Keyring, password: string, backedUp: boolean) {
    const { blob, vek } = await createVault(keyring.serialize(), password, this.iterations);
    this.vault = blob;
    this.vek = vek;
    this.keyring = keyring;
    this.meta = { backedUp, selectedAddress: keyring.accounts()[0]?.address ?? null };
    await this.platform.persistent.set(K.vault, blob);
    await this.saveMeta();
    await this.platform.session.set(K.sessionVek, encodeBase64(vek));
    await this.emitState();
  }

  // ---------------------------------------------------------------- lock

  async unlock(password: string): Promise<void> {
    if (!this.vault) throw new WalletError("NOT_INITIALIZED", "No wallet yet");
    const { secrets, vek } = await this.openVaultChecked<KeyringSecrets>(password);
    await this.finishUnlock(secrets, vek);
  }

  /** Shared by password and passkey unlock. */
  private async finishUnlock(secrets: KeyringSecrets, vek: Uint8Array): Promise<void> {
    this.keyring = new Keyring(secrets);
    this.vek = vek;
    if (!this.meta.selectedAddress || !this.keyring.has(this.meta.selectedAddress)) {
      this.meta.selectedAddress = this.keyring.accounts()[0]?.address ?? null;
      await this.saveMeta();
    }
    await this.platform.session.set(K.sessionVek, encodeBase64(vek));
    await this.emitState();
    this.emitAccountsToSites();
  }

  // ---------------------------------------------------------------- passkey (Touch ID) unlock

  private passkeyConfig() {
    if (!this.options.passkey) throw new WalletError("NOT_SUPPORTED", "Passkey unlock is not available here");
    return this.options.passkey;
  }

  private newChallenge(kind: "setup-create" | "setup-get" | "unlock", extra: { prfSalt?: string; pair?: string } = {}): string {
    const now = Date.now();
    for (const [c, v] of this.passkeyChallenges) if (v.expires < now) this.passkeyChallenges.delete(c);
    const challenge = bytesToB64url(randomBytes(32));
    this.passkeyChallenges.set(challenge, { kind, expires: now + PASSKEY_CHALLENGE_TTL_MS, ...extra });
    return challenge;
  }

  /** Takes (and removes) a challenge we issued; throws if unknown, expired or of another kind. */
  private takeChallenge(clientDataJSON: string, kind: "setup-create" | "setup-get" | "unlock") {
    let challenge = "";
    try {
      challenge = (JSON.parse(new TextDecoder().decode(b64urlToBytes(clientDataJSON))) as { challenge?: string }).challenge ?? "";
    } catch {
      /* handled below */
    }
    const entry = this.passkeyChallenges.get(challenge);
    this.passkeyChallenges.delete(challenge);
    if (!entry || entry.kind !== kind || entry.expires < Date.now()) {
      throw new WalletError("PASSKEY_INVALID", "This passkey request expired. Please try again.");
    }
    return { challenge, ...entry };
  }

  /**
   * Step 1 of turning on Touch ID unlock. Requires the wallet to be unlocked AND the password
   * (like MetaMask). Returns options for create() and the follow-up get() that yields the PRF.
   */
  async beginPasskeySetup(password: string): Promise<PasskeySetupOptions> {
    this.passkeyConfig();
    this.requireKeyring();
    if (!this.vault) throw new WalletError("NOT_INITIALIZED", "No wallet yet");
    await this.openVaultChecked(password); // throws WRONG_PASSWORD / TOO_MANY_ATTEMPTS
    const prfSalt = bytesToB64url(randomBytes(32));
    const getChallenge = this.newChallenge("setup-get", { prfSalt });
    const createChallenge = this.newChallenge("setup-create", { prfSalt, pair: getChallenge });
    return { rpName: "PIKS", userName: "PIKS", userId: bytesToB64url(randomBytes(16)), createChallenge, getChallenge, prfSalt };
  }

  /**
   * Step 2: verify the new passkey (registration + a signed assertion with its PRF output),
   * then store a second copy of the vault key wrapped under the passkey-derived key.
   */
  async finishPasskeySetup(input: { registration: PasskeyRegistration; assertion: PasskeyAssertion }): Promise<void> {
    const { rpId, origin } = this.passkeyConfig();
    if (!this.vault || !this.vek) throw new WalletError("LOCKED", "Wallet is locked");
    const { registration: reg, assertion } = input;
    const created = this.takeChallenge(reg.clientDataJSON, "setup-create");
    verifyClientData(reg.clientDataJSON, { type: "webauthn.create", challenge: created.challenge, origin });
    const got = this.takeChallenge(assertion.clientDataJSON, "setup-get");
    if (got.challenge !== created.pair || reg.credentialId !== assertion.credentialId) {
      throw new WalletError("PASSKEY_INVALID", "Passkey setup responses do not match");
    }
    const publicKey = encodeBase64(b64urlToBytes(reg.publicKey));
    const signCount = await verifyAssertion(assertion, { credentialId: reg.credentialId, publicKey, alg: reg.alg, signCount: 0 }, { challenge: got.challenge, origin, rpId });
    const key = await derivePasskeyKey(b64urlToBytes(assertion.prfFirst), b64urlToBytes(reg.credentialId));
    this.vault = {
      ...this.vault,
      passkey: {
        credentialId: reg.credentialId,
        publicKey,
        alg: reg.alg,
        prfSalt: created.prfSalt!,
        wrappedVek: await sealWithKey(key, this.vek),
        signCount,
        createdAt: Date.now(),
      },
    };
    await this.platform.persistent.set(K.vault, this.vault);
    await this.emitState();
  }

  /** Options for navigator.credentials.get() on the lock screen. */
  async beginPasskeyUnlock(): Promise<PasskeyUnlockOptions> {
    this.passkeyConfig();
    const pk = this.vault?.passkey;
    if (!pk) throw new WalletError("PASSKEY_NOT_ENABLED", "Touch ID unlock is not set up");
    return { challenge: this.newChallenge("unlock"), credentialId: pk.credentialId, prfSalt: pk.prfSalt };
  }

  /** Verifies the assertion, derives the key from its PRF output, unwraps the VEK and unlocks. */
  async unlockWithPasskey(assertion: PasskeyAssertion): Promise<void> {
    const { rpId, origin } = this.passkeyConfig();
    const pk = this.vault?.passkey;
    if (!this.vault || !pk) throw new WalletError("PASSKEY_NOT_ENABLED", "Touch ID unlock is not set up");
    const { challenge } = this.takeChallenge(assertion.clientDataJSON, "unlock");
    const signCount = await verifyAssertion(assertion, pk, { challenge, origin, rpId });
    const key = await derivePasskeyKey(b64urlToBytes(assertion.prfFirst), b64urlToBytes(pk.credentialId));
    let vek: Uint8Array;
    try {
      vek = await openWithKey(key, pk.wrappedVek);
    } catch {
      throw new WalletError("PASSKEY_INVALID", "This passkey can't unlock the wallet. Use your password.");
    }
    const secrets = await decryptWithVek<KeyringSecrets>(this.vault, vek);
    if (signCount !== pk.signCount) {
      this.vault = { ...this.vault, passkey: { ...pk, signCount } };
      await this.platform.persistent.set(K.vault, this.vault);
    }
    await this.finishUnlock(secrets, vek);
  }

  /** Turns Touch ID unlock off: deletes the passkey-wrapped copy of the vault key. */
  async disablePasskeyUnlock(): Promise<void> {
    this.requireKeyring();
    if (!this.vault?.passkey) return;
    const { passkey: _removed, ...rest } = this.vault;
    this.vault = rest;
    await this.platform.persistent.set(K.vault, this.vault);
    await this.emitState();
  }

  async lock(): Promise<void> {
    this.keyring = null;
    this.vek?.fill(0);
    this.vek = null;
    this.pendingBackup = null;
    await this.platform.session.remove(K.sessionVek);
    await this.emitState();
    this.emitAccountsToSites();
  }

  async changePassword(oldPassword: string, newPassword: string): Promise<void> {
    if (!this.vault) throw new WalletError("NOT_INITIALIZED", "No wallet yet");
    this.checkPassword(newPassword);
    const { vek } = await this.openVaultChecked(oldPassword);
    this.vault = await rewrapVek(this.vault, vek, newPassword, this.iterations);
    await this.platform.persistent.set(K.vault, this.vault);
  }

  /** Shows recovery phrase `wallet` (0 = primary) after re-checking the password. */
  async revealPhrase(password: string, wallet = 0): Promise<string[]> {
    if (!this.vault) throw new WalletError("NOT_INITIALIZED", "No wallet yet");
    const { secrets } = await this.openVaultChecked<KeyringSecrets>(password);
    const phrase = wallet === 0 ? secrets.mnemonic : secrets.wallets?.[wallet - 1]?.mnemonic;
    if (!phrase) throw new WalletError("INVALID_PHRASE", "This wallet has no recovery phrase");
    return phrase.split(" ");
  }

  /**
   * Account details → "Private keys". Re-checks the password against the vault every time
   * (being unlocked is not enough) and never stores what it returns.
   */
  async exportPrivateKeys(address: string, password: string): Promise<ExportedKeys> {
    if (!this.vault) throw new WalletError("NOT_INITIALIZED", "No wallet yet");
    if (!isAddress(address)) throw new WalletError("UNKNOWN_ACCOUNT", "Account not in this wallet");
    await this.openVaultChecked(password); // throws WRONG_PASSWORD / TOO_MANY_ATTEMPTS
    return this.requireKeyring().exportKeys(getAddress(address));
  }

  /** Deletes the vault and all local data. Only the 18 words can restore the accounts. */
  async resetWallet(): Promise<void> {
    this.approvals.rejectAll();
    await this.lock();
    await this.permissions.revokeAll();
    await this.addressBook.clear();
    this.vault = null;
    this.meta = { backedUp: false, selectedAddress: null };
    await this.platform.persistent.remove(K.vault);
    await this.saveMeta();
    await this.emitState();
  }

  /**
   * "Forgot password": replaces whatever is on this device with the wallet from `phrase`.
   * Validates the phrase and new password first, so a typo never wipes the current wallet.
   */
  async restoreWallet(phrase: string, password: string): Promise<void> {
    this.checkPassword(password);
    if (!isValidPhrase(phrase)) throw new WalletError("INVALID_PHRASE", "Invalid recovery phrase");
    if (this.vault) await this.resetWallet();
    await this.importWallet(phrase, password);
  }

  /**
   * Opens the vault with a password, counting failures. After 5 wrong passwords in a row the
   * next try must wait 30 s, then 60 s, 2 min ... up to 15 min. A correct password resets it.
   */
  private async openVaultChecked<T>(password: string): Promise<{ secrets: T; vek: Uint8Array }> {
    if (!this.vault) throw new WalletError("NOT_INITIALIZED", "No wallet yet");
    const now = Date.now();
    const until = this.meta.lockoutUntil ?? 0;
    if (now < until) {
      throw new WalletError("TOO_MANY_ATTEMPTS", `Too many wrong passwords. Try again in ${Math.ceil((until - now) / 1000)} s.`);
    }
    try {
      const opened = await openVault<T>(this.vault, password);
      if (this.meta.passwordFailures || this.meta.lockoutUntil) {
        this.meta.passwordFailures = 0;
        this.meta.lockoutUntil = undefined;
        await this.saveMeta();
      }
      return opened;
    } catch (err) {
      if ((err as WalletError).code === "WRONG_PASSWORD") {
        const n = (this.meta.passwordFailures ?? 0) + 1;
        this.meta.passwordFailures = n;
        if (n >= FREE_PASSWORD_ATTEMPTS) {
          this.meta.lockoutUntil = Date.now() + Math.min(MAX_LOCKOUT_MS, 30_000 * 2 ** (n - FREE_PASSWORD_ATTEMPTS));
        }
        await this.saveMeta();
      }
      throw err;
    }
  }

  private checkPassword(password: string) {
    if (typeof password !== "string" || password.length < this.minPasswordLength) {
      throw new WalletError("WEAK_PASSWORD", `Password must be at least ${this.minPasswordLength} characters`);
    }
  }

  // ---------------------------------------------------------------- accounts

  async getAccounts(): Promise<Account[]> {
    return this.requireKeyring().accounts().map((a) => this.named(a));
  }

  /** Derives the next account from recovery phrase `wallet` (0 = primary). */
  async addAccount(wallet = 0): Promise<Account> {
    const account = this.requireKeyring().addHdAccount(wallet);
    await this.persistKeyring();
    return this.named(account);
  }

  async importPrivateKey(privateKey: string): Promise<Account> {
    const account = this.requireKeyring().importPrivateKey(privateKey);
    await this.persistKeyring();
    return this.named(account);
  }

  /** Adds another recovery phrase as its own wallet group and selects its first account. */
  async addWallet(phrase: string): Promise<Account> {
    const account = this.requireKeyring().addWallet(phrase);
    await this.persistKeyring();
    await this.selectAccount(account.address);
    return this.named(account);
  }

  async renameAccount(address: string, name: string): Promise<void> {
    if (!isAddress(address) || !this.requireKeyring().has(address)) {
      throw new WalletError("UNKNOWN_ACCOUNT", "Account not in this wallet");
    }
    const clean = String(name ?? "").replace(/\s+/g, " ").trim().slice(0, 32);
    const names = { ...(this.meta.names ?? {}) };
    if (clean) names[address.toLowerCase()] = clean;
    else delete names[address.toLowerCase()]; // empty name = back to the default
    this.meta.names = names;
    await this.saveMeta();
    await this.emitState();
  }

  /** Removes an account imported by private key. Sites lose access to it immediately. */
  async removeAccount(address: string): Promise<void> {
    const keyring = this.requireKeyring();
    keyring.removeImported(address);
    await this.persistKeyring();
    if (this.meta.names) delete this.meta.names[address.toLowerCase()];
    if (this.meta.selectedAddress?.toLowerCase() === address.toLowerCase()) {
      this.meta.selectedAddress = keyring.accounts()[0]?.address ?? null;
    }
    await this.saveMeta();
    await this.emitState();
    this.emitAccountsToSites();
  }

  private named(a: Account): Account {
    const custom = this.meta.names?.[a.address.toLowerCase()];
    return custom ? { ...a, name: custom } : a;
  }

  async selectAccount(address: string): Promise<void> {
    if (!isAddress(address) || !this.requireKeyring().has(address)) {
      throw new WalletError("UNKNOWN_ACCOUNT", "Account not in this wallet");
    }
    this.meta.selectedAddress = getAddress(address);
    await this.saveMeta();
    await this.emitState();
    this.emitAccountsToSites();
  }

  private selected(address?: string): string {
    const keyring = this.requireKeyring();
    const a = address ?? this.meta.selectedAddress;
    if (!a || !keyring.has(a)) throw new WalletError("UNKNOWN_ACCOUNT", "No account selected");
    return getAddress(a);
  }

  private async persistKeyring() {
    if (!this.vault || !this.vek || !this.keyring) throw new WalletError("LOCKED", "Wallet is locked");
    this.vault = await updateVaultData(this.vault, this.vek, this.keyring.serialize());
    await this.platform.persistent.set(K.vault, this.vault);
  }

  private saveMeta() {
    return this.platform.persistent.set(K.meta, this.meta);
  }

  // ---------------------------------------------------------------- networks

  async getNetworks(): Promise<NetworkConfig[]> {
    return this.networks.list();
  }

  /** Shows EVM network `chainId` (also what dApps see). Leaves Bitcoin view if it was on. */
  async switchNetwork(chainId: number): Promise<void> {
    const wasBtc = !!this.meta.btcNetwork;
    if (wasBtc) {
      this.meta.btcNetwork = null;
      await this.saveMeta();
    }
    if (chainId !== this.networks.chainId) {
      await this.networks.switchTo(chainId);
      this.emit({ type: "chainChanged", chainId: toHexChainId(chainId) });
    } else if (!wasBtc) {
      return;
    }
    await this.emitState();
  }

  // ---------------------------------------------------------------- bitcoin

  async getBtcNetworks(): Promise<BtcNetworkConfig[]> {
    return this.btcNetworks;
  }

  /** Shows a Bitcoin network in the UI. dApps keep seeing the current EVM chain. */
  async selectBtcNetwork(id: BtcNetworkId): Promise<void> {
    this.btcNet(id);
    this.meta.btcNetwork = id;
    await this.saveMeta();
    await this.emitState();
  }

  async getBtcBalance(address?: string, network?: BtcNetworkId): Promise<BtcBalance> {
    const n = this.btcNet(network);
    return this.bitcoin.balance(n, this.btcAddressOf(address, n));
  }

  async getBtcActivity(address?: string, network?: BtcNetworkId): Promise<BtcTx[]> {
    const n = this.btcNet(network);
    return this.bitcoin.history(n, this.btcAddressOf(address, n));
  }

  async getBtcFees(network?: BtcNetworkId): Promise<BtcFeeRates> {
    return this.bitcoin.fees(this.btcNet(network));
  }

  /** "Max" for Bitcoin: every coin minus the fee at `feeRate`, without needing a recipient. */
  async getBtcMaxSend(req: { from?: string; feeRate: number; network?: BtcNetworkId }): Promise<MaxSendable & { feeSats: string }> {
    const n = this.btcNet(req.network);
    const address = this.btcAddressOf(req.from, n);
    const plan = planBtcSweep(await this.bitcoin.utxos(n, address), Number(req.feeRate));
    return { amount: formatUnits(plan.amount, n.decimals), raw: plan.amount.toString(), symbol: n.symbol, feeSats: plan.fee.toString() };
  }

  /** Picks coins and computes the exact fee, without signing. */
  async estimateBtcSend(req: BtcSendRequest): Promise<BtcSendQuote> {
    return (await this.prepareBtcSend(req)).quote;
  }

  /** Builds, signs (in this process) and broadcasts a Bitcoin payment. */
  async sendBtc(req: BtcSendRequest): Promise<{ txid: string }> {
    const { n, plan, key, to } = await this.prepareBtcSend(req);
    const signed = signBtcSend({ plan, network: n, privateKey: key.privateKey, publicKey: key.publicKey, to });
    key.privateKey.fill(0);
    const txid = await this.bitcoin.broadcast(n, signed.hex);
    return { txid };
  }

  private async prepareBtcSend(req: BtcSendRequest) {
    const n = this.btcNet(req.network);
    const key = this.requireKeyring().btcKey(this.selected(req.from), n);
    const to = assertBtcAddress(req.to, n);
    if (!(Number(req.feeRate) <= MAX_BTC_FEE_RATE)) {
      throw new WalletError("INVALID_AMOUNT", `The network fee rate (${req.feeRate} sat/vB) looks wrong. Try again later.`);
    }
    const utxos = await this.bitcoin.utxos(n, key.address);
    let plan;
    if (req.max) {
      plan = planBtcSweep(utxos, Number(req.feeRate));
    } else {
      const amountText = String(req.amount ?? "").trim();
      if (!/^\d+(\.\d+)?$/.test(amountText)) throw new WalletError("INVALID_AMOUNT", "Amount must be a positive number");
      let amount: bigint;
      try {
        amount = parseUnits(amountText, n.decimals);
      } catch {
        throw new WalletError("INVALID_AMOUNT", `Too many decimal places (max ${n.decimals})`);
      }
      plan = planBtcSend(utxos, amount, Number(req.feeRate));
    }
    const quote: BtcSendQuote = {
      network: n.id,
      from: key.address,
      to,
      amountSats: plan.amount.toString(),
      feeSats: plan.fee.toString(),
      feeRate: plan.feeRate,
      vsize: plan.vsize,
      amountFormatted: formatUnits(plan.amount, n.decimals),
      totalFormatted: formatUnits(plan.amount + plan.fee, n.decimals),
      feeFormatted: formatUnits(plan.fee, n.decimals),
    };
    return { n, plan, key, to, quote };
  }

  private btcNet(id?: BtcNetworkId): BtcNetworkConfig {
    const want = id ?? this.meta.btcNetwork ?? "btc";
    const n = this.btcNetworks.find((x) => x.id === want) ?? (this.btcNetworks === BTC_NETWORKS ? btcNetwork(want) : undefined);
    if (!n) throw new WalletError("UNKNOWN_NETWORK", `Unknown Bitcoin network ${want}`);
    return n;
  }

  private btcAddressOf(address: string | undefined, n: BtcNetworkConfig): string {
    const a = this.requireKeyring().accounts().find((x) => x.address === this.selected(address));
    const btcAddress = a?.btc?.[n.id];
    if (!btcAddress) throw new WalletError("UNKNOWN_ACCOUNT", "This account was imported with a private key and has no Bitcoin address");
    return btcAddress;
  }

  async addNetwork(config: NetworkConfig): Promise<NetworkConfig> {
    return this.networks.add(config);
  }

  // ---------------------------------------------------------------- assets

  async getBalances(address?: string): Promise<TokenBalance[]> {
    const owner = this.selected(address);
    const chainId = this.networks.chainId;
    const market = await this.syncMarket(owner, chainId);
    const balances = await this.tokens.balances(owner, chainId);
    if (!market.length) return balances;
    const logos = new Map(market.filter((t) => t.address && t.logo).map((t) => [t.address!.toLowerCase(), t.logo!]));
    return balances.map((b) => {
      const logo = b.address ? logos.get(b.address.toLowerCase()) : undefined;
      return logo ? { ...b, logo } : b;
    });
  }

  /**
   * Asks the PIKS API what the account holds and adds new tokens to the list (like MetaMask's
   * token detection). On mainnets only tokens with a market price are added, which keeps out
   * worthless airdropped spam; test networks have no prices, so there every token is added.
   * Lookalike (scam) tokens and tokens the user removed are never added.
   * Best-effort: without the API, or when it fails, the wallet carries on with its own list.
   */
  private async syncMarket(owner: string, chainId: number): Promise<MarketToken[]> {
    const api = this.options.piksApi;
    if (!api) return [];
    try {
      const market = await api.tokens(chainId, owner);
      this.market.set(`${chainId}:${owner.toLowerCase()}`, market);
      const testnet = this.networks.find(chainId)?.testnet === true;
      await this.tokens.addDetected(
        market
          .filter((t) => t.address && !t.suspicious && (testnet || t.price))
          .map((t) => ({ chainId, address: t.address!, symbol: t.symbol, name: t.name, decimals: t.decimals })),
        chainId,
      );
      return market;
    } catch {
      return this.market.get(`${chainId}:${owner.toLowerCase()}`) ?? [];
    }
  }

  async getTokens(): Promise<Token[]> {
    return this.tokens.list();
  }

  // ---------------------------------------------------------------- prices

  /** Live ACF price from the pool on Polygon (works on any selected network). */
  async getAcfPrice(): Promise<AcfPrice> {
    return this.prices.acfPrice();
  }

  /** ACF price change over rolling 24h / 7d / 1m windows, from the pool's state at past blocks. */
  async getAcfPriceChanges(): Promise<AcfPriceChanges> {
    return this.priceHistory.changes();
  }

  /** USD prices for tokens on the current network, keyed by lowercase token address. */
  async getPrices(): Promise<Record<string, string>> {
    const chainId = this.networks.chainId;
    const owner = this.meta.selectedAddress;
    const [own, market] = await Promise.all([
      this.prices.prices(chainId),
      owner ? this.syncMarket(owner, chainId) : Promise.resolve([] as MarketToken[]),
    ]);
    // Our own sources (Chainlink, the ACF pool) win; the API fills in every other token.
    for (const t of market) {
      if (!t.price || t.suspicious) continue;
      const k = t.address ? t.address.toLowerCase() : NATIVE_PRICE_KEY;
      own[k] ??= t.price;
    }
    return own;
  }

  async getCoinPrices(): Promise<CoinPrices> {
    return this.prices.coinPrices();
  }

  async importToken(address: string): Promise<Token> {
    return this.tokens.import(address);
  }

  async removeToken(address: string): Promise<void> {
    return this.tokens.remove(address);
  }

  // ---------------------------------------------------------------- send / activity

  async estimateSend(req: SendRequest): Promise<FeeQuote> {
    return this.tx.estimateSend({ ...req, from: this.selected(req.from) });
  }

  /** Fee levels (Low / Market / Aggressive) and network status for the "Edit network fee" sheet. */
  async getGasOptions(chainId?: number): Promise<GasOptions> {
    return this.tx.gasOptions(chainId ?? this.networks.chainId);
  }

  /** "Max" button: the most that can be sent now (token balance, or native balance minus fee). */
  async getMaxSendAmount(req: { from?: string; token?: string; chainId?: number }): Promise<MaxSendable> {
    return this.tx.maxSendable(this.selected(req.from), req.token, req.chainId);
  }

  async send(req: SendRequest): Promise<{ hash: string }> {
    const keyring = this.requireKeyring();
    const { tx, record } = await this.tx.buildSend({ ...req, from: this.selected(req.from) });
    return { hash: await this.tx.send(keyring, tx, record) };
  }

  /**
   * Function name and inputs of a pending dApp transaction, looked up like MetaMask does
   * (proxy check, Sourcify, then 4byte). null when turned off, not a contract call, or unknown.
   */
  async decodeTransaction(approvalId: string): Promise<DecodedCall | null> {
    this.requireKeyring();
    if (this.meta.decodeContractCalls === false) return null;
    const approval = this.approvals.list().find((a) => a.id === String(approvalId));
    if (!approval || approval.type !== "send_transaction") return null;
    const p = approval.params as { to?: string | null; data?: string; chainId?: number };
    if (!p.to || typeof p.data !== "string" || typeof p.chainId !== "number") return null;
    return this.decoder.decode({ data: p.data, to: p.to, chainId: p.chainId, provider: this.networks.provider(p.chainId) });
  }

  async setDecodeContractCalls(enabled: boolean): Promise<void> {
    this.meta.decodeContractCalls = enabled === true;
    await this.saveMeta();
    await this.emitState();
  }

  async getActivity(address?: string): Promise<TxRecord[]> {
    const owner = this.selected(address);
    const chainId = this.networks.chainId;
    const source = this.options.historySource ?? this.options.piksApi?.historySource();
    if (source) {
      try {
        const remote = await source.fetch({
          chainId,
          address: owner,
          tokens: await this.tokens.list(chainId),
          provider: this.networks.provider(chainId),
        });
        return this.activity.merge(chainId, owner, remote);
      } catch {
        // History is best-effort; local records still show.
      }
    }
    return this.activity.list(chainId, owner);
  }

  /** Every account on every network, not just the one on screen (a send can outlive a network switch). */
  async refreshPendingTransactions(): Promise<number> {
    if (!this.keyring) return 0;
    let n = 0;
    for (const network of this.networks.list()) {
      for (const a of this.keyring.accounts()) {
        // One network failing (RPC down) must not stop the others.
        n += (await this.tx.refreshPending(network.chainId, a.address).catch(() => [])).length;
      }
    }
    return n;
  }

  // ---------------------------------------------------------------- approvals / sites

  async getPendingApprovals(): Promise<Approval[]> {
    return this.approvals.list();
  }

  async resolveApproval(id: string, decision: ApprovalDecision): Promise<void> {
    if (decision.approved && !this.keyring) throw new WalletError("LOCKED", "Unlock the wallet before approving");
    this.approvals.resolve(id, decision);
  }

  // ---------------------------------------------------------------- address book

  async getContacts(): Promise<Contact[]> {
    this.requireKeyring();
    return this.addressBook.list();
  }

  async saveContact(input: ContactInput): Promise<Contact> {
    this.requireKeyring();
    return this.addressBook.save(input, (network, address) => this.normalizeSavedAddress(network, address));
  }

  async deleteContact(id: string): Promise<void> {
    this.requireKeyring();
    await this.addressBook.remove(String(id));
  }

  /**
   * Addresses this wallet sent to on `network`, newest first. EVM: sends made in the wallet
   * from any account (not dApp transactions, whose "to" is a contract). Bitcoin: the
   * selected account's history.
   */
  async getRecentRecipients(network: string, limit = 20): Promise<RecentRecipient[]> {
    const keyring = this.requireKeyring();
    const latest = new Map<string, RecentRecipient>();
    const note = (address: string, timestamp: number) => {
      const k = /^(0x|bc1|tb1)/i.test(address) ? address.toLowerCase() : address;
      const prev = latest.get(k);
      if (!prev || prev.timestamp < timestamp) latest.set(k, { address, timestamp });
    };
    const evm = /^eip155:(\d+)$/.exec(network);
    if (evm) {
      const chainId = Number(evm[1]);
      for (const a of keyring.accounts()) {
        for (const r of await this.activity.list(chainId, a.address)) {
          if (r.direction === "out" && !r.origin && r.status !== "failed" && isAddress(r.to)) note(getAddress(r.to), r.timestamp);
        }
      }
    } else {
      const n = this.btcNet(network as BtcNetworkId);
      const txs = await this.bitcoin.history(n, this.btcAddressOf(undefined, n)).catch(() => [] as BtcTx[]);
      for (const t of txs) if (t.direction === "out" && t.counterparty) note(t.counterparty, t.timestamp);
    }
    return [...latest.values()].sort((a, b) => b.timestamp - a.timestamp).slice(0, Math.max(1, Math.min(50, limit)));
  }

  /** Checks a saved address against its network: known network, valid address, normalized. */
  private normalizeSavedAddress(network: string, address: string): { network: AddressNetwork; address: string } {
    const evm = /^eip155:(\d+)$/.exec(network);
    if (evm) {
      const n = this.networks.find(Number(evm[1]));
      if (!n) throw new WalletError("UNKNOWN_NETWORK", "Choose a network");
      if (!isAddress(address)) throw new WalletError("INVALID_ADDRESS", `Not a valid ${n.name} address`);
      return { network: `eip155:${n.chainId}`, address: getAddress(address) };
    }
    const n = this.btcNetworks.find((x) => x.id === network);
    if (!n) throw new WalletError("UNKNOWN_NETWORK", "Choose a network");
    const a = assertBtcAddress(address, n);
    return { network: n.id, address: /^(bc1|tb1)/i.test(a) ? a.toLowerCase() : a };
  }

  async getConnectedSites(): Promise<ConnectedSite[]> {
    return this.permissions.list();
  }

  async disconnectSite(origin: string): Promise<void> {
    await this.permissions.revoke(origin);
    this.emit({ type: "accountsChanged", origin, accounts: [] });
  }

  // ---------------------------------------------------------------- dApps

  /** EIP-1193 entry point. `origin` must come from the browser (port.sender), never from the page. */
  request(origin: string, req: Eip1193Request): Promise<unknown> {
    return handleRpcRequest(this, origin, req);
  }

  /** @internal */
  emitInternal(e: WalletEvent) {
    this.emit(e);
  }
}
