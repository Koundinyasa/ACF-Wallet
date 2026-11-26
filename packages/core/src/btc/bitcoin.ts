import * as btc from "@scure/btc-signer";
import { WalletError } from "../errors";
import type { BtcNetworkConfig, BtcNetworkId } from "../types";

/**
 * Bitcoin networks. Data comes from the public mempool.space Esplora API (no key, CORS enabled).
 * Point apiUrl at our own Esplora/mempool instance for production.
 */
export const BTC_NETWORKS: BtcNetworkConfig[] = [
  {
    id: "btc",
    name: "Bitcoin",
    symbol: "BTC",
    decimals: 8,
    coinType: 0,
    apiUrl: "https://mempool.space/api",
    explorerUrl: "https://mempool.space",
  },
  {
    id: "btc-testnet4",
    name: "Bitcoin Testnet4",
    symbol: "tBTC",
    decimals: 8,
    coinType: 1,
    apiUrl: "https://mempool.space/testnet4/api",
    explorerUrl: "https://mempool.space/testnet4",
    testnet: true,
  },
];

export function btcNetwork(id: BtcNetworkId): BtcNetworkConfig {
  const n = BTC_NETWORKS.find((x) => x.id === id);
  if (!n) throw new WalletError("UNKNOWN_NETWORK", `Unknown Bitcoin network ${id}`);
  return n;
}

/**
 * Fee policy, same as MetaMask's Bitcoin wallet: no fee picker; always target the next block
 * (mempool.space "fastest" rate), and fall back to 5 sat/vB if the rate can't be fetched.
 */
export const BTC_TARGET_BLOCKS = 1;
export const BTC_FALLBACK_FEE_RATE = 5;
/** Average Bitcoin block interval, for the "estimated time" shown before sending. */
export const BTC_BLOCK_MINUTES = 10;

/** scure's address/bech32 parameters for a network (mainnet "bc", test networks "tb"). */
export const scureNetwork = (n: BtcNetworkConfig) => (n.coinType === 0 ? btc.NETWORK : btc.TEST_NETWORK);

/**
 * BIP-84 native SegWit path. Account N of the wallet = BTC account N' with a single
 * receive address (index 0), the same layout MetaMask uses for its Bitcoin accounts.
 */
export const btcPath = (coinType: number, account: number) => `m/84'/${coinType}'/${account}'/0/0`;

/** p2wpkh address for a compressed public key. */
export function p2wpkhAddress(publicKey: Uint8Array, n: BtcNetworkConfig): string {
  return btc.p2wpkh(publicKey, scureNetwork(n)).address!;
}

/** Private key in Wallet Import Format (what Bitcoin wallets accept for "import private key"). */
export function toWif(privateKey: Uint8Array, n: BtcNetworkConfig): string {
  return btc.WIF(scureNetwork(n)).encode(privateKey);
}

/** Throws INVALID_ADDRESS unless `address` is a valid address on network `n` (any standard type). */
export function assertBtcAddress(address: string, n: BtcNetworkConfig): string {
  const a = address.trim();
  try {
    btc.Address(scureNetwork(n)).decode(a);
  } catch {
    throw new WalletError("INVALID_ADDRESS", `Not a valid ${n.name} address`);
  }
  return a;
}

// ---------------------------------------------------------------- coin selection

export interface Utxo {
  txid: string;
  vout: number;
  /** satoshis */
  value: number;
  confirmed: boolean;
}

/** Virtual sizes for p2wpkh spends (vbytes). */
const TX_OVERHEAD_VB = 10.5;
const P2WPKH_INPUT_VB = 68;
const OUTPUT_VB = 31;
/** Change below this is not worth an output; it is left to the miner instead. */
export const DUST_SATS = 546n;

export interface BtcSendPlan {
  inputs: Utxo[];
  amount: bigint;
  fee: bigint;
  change: bigint;
  vsize: number;
  feeRate: number;
}

const feeFor = (inputs: number, outputs: number, rate: number) =>
  BigInt(Math.ceil((TX_OVERHEAD_VB + inputs * P2WPKH_INPUT_VB + outputs * OUTPUT_VB) * rate));

/**
 * Picks coins for `amount` at `feeRate` sat/vB: confirmed coins first, largest first,
 * adding until amount + fee is covered. Change under the dust limit goes to the fee.
 */
export function planBtcSend(utxos: Utxo[], amount: bigint, feeRate: number): BtcSendPlan {
  if (amount <= 0n) throw new WalletError("INVALID_AMOUNT", "Amount must be greater than zero");
  if (amount < DUST_SATS) throw new WalletError("INVALID_AMOUNT", `Minimum amount is ${DUST_SATS} sats`);
  if (!(feeRate >= 1)) throw new WalletError("INVALID_AMOUNT", "Fee rate must be at least 1 sat/vB");

  const sorted = [...utxos].sort((a, b) => Number(b.confirmed) - Number(a.confirmed) || b.value - a.value);
  const picked: Utxo[] = [];
  let total = 0n;
  for (const u of sorted) {
    picked.push(u);
    total += BigInt(u.value);
    const withChange = feeFor(picked.length, 2, feeRate);
    if (total >= amount + withChange) {
      const change = total - amount - withChange;
      if (change >= DUST_SATS) {
        return { inputs: picked, amount, fee: withChange, change, vsize: vsize(picked.length, 2), feeRate };
      }
      // No change output: everything above amount is fee (at least the 1-output fee).
      return { inputs: picked, amount, fee: total - amount, change: 0n, vsize: vsize(picked.length, 1), feeRate };
    }
    const noChange = feeFor(picked.length, 1, feeRate);
    if (total >= amount + noChange) {
      return { inputs: picked, amount, fee: total - amount, change: 0n, vsize: vsize(picked.length, 1), feeRate };
    }
  }
  const need = amount + feeFor(Math.max(1, sorted.length), 1, feeRate);
  throw new WalletError("INSUFFICIENT_FUNDS", `Not enough BTC: need ${need} sats including fee, have ${total} sats`);
}

/** "Max": spend every coin, one output, no change. amount = total - fee. */
export function planBtcSweep(utxos: Utxo[], feeRate: number): BtcSendPlan {
  if (!(feeRate >= 1)) throw new WalletError("INVALID_AMOUNT", "Fee rate must be at least 1 sat/vB");
  if (!utxos.length) throw new WalletError("INSUFFICIENT_FUNDS", "This account has no BTC to send");
  const total = utxos.reduce((s, u) => s + BigInt(u.value), 0n);
  const fee = feeFor(utxos.length, 1, feeRate);
  const amount = total - fee;
  if (amount < DUST_SATS) {
    throw new WalletError("INSUFFICIENT_FUNDS", `Balance (${total} sats) is too small to cover the ${fee}-sat network fee`);
  }
  return { inputs: [...utxos], amount, fee, change: 0n, vsize: vsize(utxos.length, 1), feeRate };
}

const vsize = (inputs: number, outputs: number) => Math.ceil(TX_OVERHEAD_VB + inputs * P2WPKH_INPUT_VB + outputs * OUTPUT_VB);

/**
 * Builds and signs a p2wpkh transaction for `plan`. Every input belongs to `from`
 * (one address per account), so the witness UTXO script is the same for all of them.
 */
export function signBtcSend(opts: {
  plan: BtcSendPlan;
  network: BtcNetworkConfig;
  privateKey: Uint8Array;
  publicKey: Uint8Array;
  to: string;
}): { hex: string; txid: string; vsize: number } {
  const net = scureNetwork(opts.network);
  const own = btc.p2wpkh(opts.publicKey, net);
  const tx = new btc.Transaction();
  for (const u of opts.plan.inputs) {
    tx.addInput({ txid: u.txid, index: u.vout, witnessUtxo: { script: own.script, amount: BigInt(u.value) } });
  }
  tx.addOutputAddress(opts.to, opts.plan.amount, net);
  if (opts.plan.change > 0n) tx.addOutputAddress(own.address!, opts.plan.change, net);
  tx.sign(opts.privateKey);
  tx.finalize();
  return { hex: tx.hex, txid: tx.id, vsize: tx.vsize };
}
