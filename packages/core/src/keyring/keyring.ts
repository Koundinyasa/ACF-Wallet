import {
  HDNodeWallet,
  Mnemonic,
  Wallet,
  getAddress,
  getBytes,
  isHexString,
  type Provider,
  type TransactionRequest,
  type TypedDataDomain,
  type TypedDataField,
} from "ethers";
import { WalletError } from "../errors";
import type { Account } from "../types";
import { BTC_NETWORKS, btcPath, p2wpkhAddress, toWif } from "../btc/bitcoin";
import type { BtcNetworkConfig, ExportedKeys } from "../types";
import { isValidPhrase, normalizePhrase } from "./mnemonic";

/** What lives inside the encrypted vault. Never leaves the service worker. */
export interface KeyringSecrets {
  mnemonic: string | null;
  /** number of HD accounts derived so far */
  hdCount: number;
  imported: { privateKey: string }[];
  /**
   * Extra recovery phrases added later ("Add wallet" -> "Import a wallet").
   * Account.wallet = 1 is wallets[0], 2 is wallets[1], ... (0 is the primary `mnemonic`).
   * Optional so vaults written before this field existed still load.
   */
  wallets?: { mnemonic: string; hdCount: number }[];
}

export const HD_BASE_PATH = "m/44'/60'/0'/0";

type Signer = HDNodeWallet | Wallet;

/**
 * Holds decrypted keys in memory. Create it only after unlocking; drop the reference on lock.
 * Hardware accounts will plug in here later with the same sign* methods.
 */
export class Keyring {
  /** Master (m) node per wallet number: [primary, ...secrets.wallets]. null when there is no primary phrase. */
  private masters: (HDNodeWallet | null)[] = [];
  /** ETH roots (m/44'/60'/0'/0) per wallet number. */
  private roots: (HDNodeWallet | null)[] = [];
  private signers = new Map<string, Signer>();
  private ordered: Account[] = [];

  constructor(private secrets: KeyringSecrets) {
    this.load();
  }

  /** (Re)builds every signer from the secrets. Order: primary HD, extra wallets, imported keys. */
  private load() {
    this.signers.clear();
    this.ordered = [];
    const master = (m: string) => HDNodeWallet.fromMnemonic(Mnemonic.fromPhrase(m), "m");
    this.masters = [this.secrets.mnemonic ? master(this.secrets.mnemonic) : null, ...(this.secrets.wallets ?? []).map((w) => master(w.mnemonic))];
    this.roots = this.masters.map((m) => (m ? m.derivePath(HD_BASE_PATH.slice(2)) : null));
    for (let i = 0; i < this.secrets.hdCount; i++) this.deriveHd(0, i);
    (this.secrets.wallets ?? []).forEach((w, k) => {
      for (let i = 0; i < w.hdCount; i++) this.deriveHd(k + 1, i);
    });
    this.secrets.imported.forEach((k, i) => this.loadImported(k.privateKey, i + 1));
  }

  static fromNewPhrase(phrase: string): Keyring {
    if (!isValidPhrase(phrase)) throw new WalletError("INVALID_PHRASE", "Invalid recovery phrase");
    return new Keyring({ mnemonic: normalizePhrase(phrase), hdCount: 1, imported: [] });
  }

  /** The primary recovery phrase (the one created or imported at onboarding). */
  get phrase(): string | null {
    return this.secrets.mnemonic;
  }

  /** Recovery phrase of wallet `n` (0 = primary). */
  phraseOf(n: number): string | null {
    return n === 0 ? this.secrets.mnemonic : (this.secrets.wallets?.[n - 1]?.mnemonic ?? null);
  }

  /** Number of HD wallets (recovery phrases) in this keyring. */
  get walletCount(): number {
    return this.roots.length;
  }

  serialize(): KeyringSecrets {
    return structuredClone(this.secrets);
  }

  accounts(): Account[] {
    return this.ordered.map((a) => ({ ...a }));
  }

  has(address: string): boolean {
    return this.signers.has(address.toLowerCase());
  }

  /** Derives the next account of HD wallet `wallet` (0 = primary phrase). */
  addHdAccount(wallet = 0): Account {
    if (!this.roots[wallet]) throw new WalletError("INVALID_PHRASE", "This wallet has no recovery phrase");
    const entry = wallet === 0 ? this.secrets : this.secrets.wallets![wallet - 1]!;
    const account = this.deriveHd(wallet, entry.hdCount);
    entry.hdCount += 1;
    return account;
  }

  /** Adds another recovery phrase as a separate HD wallet and derives its first account. */
  addWallet(phrase: string): Account {
    if (!isValidPhrase(phrase)) throw new WalletError("INVALID_PHRASE", "Invalid recovery phrase");
    const normalized = normalizePhrase(phrase);
    const known = [this.secrets.mnemonic, ...(this.secrets.wallets ?? []).map((w) => w.mnemonic)];
    if (known.includes(normalized)) throw new WalletError("DUPLICATE_WALLET", "This recovery phrase is already in the wallet");
    (this.secrets.wallets ??= []).push({ mnemonic: normalized, hdCount: 1 });
    this.load();
    return this.accounts().find((a) => a.wallet === this.secrets.wallets!.length && a.index === 0)!;
  }

  /** Removes an account imported by private key. HD accounts cannot be removed (the phrase recreates them). */
  removeImported(address: string): void {
    const i = this.secrets.imported.findIndex((k) => new Wallet(k.privateKey).address.toLowerCase() === address.toLowerCase());
    if (i < 0) throw new WalletError("UNKNOWN_ACCOUNT", "Only accounts imported with a private key can be removed");
    this.secrets.imported.splice(i, 1);
    this.load();
  }

  importPrivateKey(privateKey: string): Account {
    const key = privateKey.trim().startsWith("0x") ? privateKey.trim() : `0x${privateKey.trim()}`;
    if (!isHexString(key, 32)) throw new WalletError("INVALID_PRIVATE_KEY", "Private key must be 32 bytes of hex");
    const wallet = new Wallet(key);
    const existing = this.ordered.find((a) => a.address === wallet.address);
    if (existing) return { ...existing };
    this.secrets.imported.push({ privateKey: key });
    return this.loadImported(key, this.secrets.imported.length);
  }

  signer(address: string, provider?: Provider): Signer {
    const s = this.signers.get(address.toLowerCase());
    if (!s) throw new WalletError("UNKNOWN_ACCOUNT", `Account ${address} is not in this wallet`);
    return provider ? (s.connect(provider) as Signer) : s;
  }

  /** personal_sign: hex data is signed as bytes, anything else as UTF-8 text. */
  async signMessage(address: string, message: string): Promise<string> {
    const payload = isHexString(message) ? getBytes(message) : message;
    return this.signer(address).signMessage(payload);
  }

  /** eth_signTypedData_v4 */
  async signTypedData(
    address: string,
    typed: { domain: TypedDataDomain; types: Record<string, TypedDataField[]>; message: Record<string, unknown> },
  ): Promise<string> {
    const { EIP712Domain: _ignored, ...types } = typed.types;
    return this.signer(address).signTypedData(typed.domain, types, typed.message);
  }

  async signTransaction(address: string, tx: TransactionRequest): Promise<string> {
    return this.signer(address).signTransaction(tx);
  }

  /** Private keys of one account (EVM hex, and Bitcoin WIF for accounts from a phrase). */
  exportKeys(address: string): ExportedKeys {
    const a = this.ordered.find((x) => x.address.toLowerCase() === address.toLowerCase());
    if (!a) throw new WalletError("UNKNOWN_ACCOUNT", `Account ${address} is not in this wallet`);
    const out: ExportedKeys = { address: a.address, evm: this.signer(a.address).privateKey };
    if (a.type === "hd") {
      out.btc = {};
      for (const n of BTC_NETWORKS) {
        const key = this.btcKey(a.address, n);
        out.btc[n.id] = toWif(key.privateKey, n);
        key.privateKey.fill(0);
      }
    }
    return out;
  }

  /**
   * Bitcoin key of the account paired with EVM `address` (same wallet, same index N:
   * m/84'/coin'/N'/0/0). Only for HD accounts; an imported EVM key has no Bitcoin side.
   */
  btcKey(address: string, network: BtcNetworkConfig): { address: string; path: string; privateKey: Uint8Array; publicKey: Uint8Array } {
    const a = this.ordered.find((x) => x.address.toLowerCase() === address.toLowerCase());
    if (!a) throw new WalletError("UNKNOWN_ACCOUNT", `Account ${address} is not in this wallet`);
    if (a.type !== "hd" || a.index === undefined) {
      throw new WalletError("UNKNOWN_ACCOUNT", "This account was imported with a private key and has no Bitcoin address");
    }
    const master = this.masters[a.wallet ?? 0];
    if (!master) throw new WalletError("INVALID_PHRASE", "This wallet has no recovery phrase");
    const path = btcPath(network.coinType, a.index);
    const node = master.derivePath(path.slice(2));
    const publicKey = getBytes(node.publicKey);
    return { address: p2wpkhAddress(publicKey, network), path, privateKey: getBytes(node.privateKey), publicKey };
  }

  private deriveHd(wallet: number, index: number): Account {
    const root = this.roots[wallet];
    if (!root) throw new WalletError("INVALID_PHRASE", "This wallet has no recovery phrase");
    const node = root.deriveChild(index);
    const account: Account = {
      address: getAddress(node.address),
      name: wallet === 0 ? `Account ${index + 1}` : `Wallet ${wallet + 1} · Account ${index + 1}`,
      type: "hd",
      wallet,
      index,
      path: `${HD_BASE_PATH}/${index}`,
      btc: this.btcAddresses(wallet, index),
    };
    const existing = this.ordered.find((a) => a.address === account.address);
    if (existing) return { ...existing };
    this.signers.set(account.address.toLowerCase(), node);
    this.ordered.push(account);
    return { ...account };
  }

  /** Public Bitcoin addresses of HD account `index` in wallet `wallet`, one per BTC network. */
  private btcAddresses(wallet: number, index: number): Account["btc"] {
    const master = this.masters[wallet];
    if (!master) return undefined;
    const out: Account["btc"] = {};
    for (const n of BTC_NETWORKS) {
      out[n.id] = p2wpkhAddress(getBytes(master.derivePath(btcPath(n.coinType, index).slice(2)).publicKey), n);
    }
    return out;
  }

  private loadImported(privateKey: string, n: number): Account {
    const wallet = new Wallet(privateKey);
    const account: Account = { address: wallet.address, name: `Imported ${n}`, type: "imported" };
    if (!this.signers.has(account.address.toLowerCase())) {
      this.signers.set(account.address.toLowerCase(), wallet);
      this.ordered.push(account);
    }
    return { ...account };
  }
}
