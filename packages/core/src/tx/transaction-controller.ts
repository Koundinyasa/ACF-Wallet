import {
  Contract,
  formatUnits,
  getAddress,
  isAddress,
  parseUnits,
  toBeHex,
  type TransactionRequest,
} from "ethers";
import { WalletError } from "../errors";
import type { ActivityStore } from "../activity/activity-store";
import type { Keyring } from "../keyring/keyring";
import type { NetworkController } from "../network/network-controller";
import type { TokenController } from "../tokens/token-controller";
import { erc20 } from "../tokens/token-controller";
import type { FeeQuote, GasOptions, GasOverride, MaxSendable, SendRequest, TxRecord } from "../types";
import { FEE_HISTORY_BLOCKS, FEE_PERCENTILES, computeGasOptions, type FeeHistory } from "./gas-fees";

/** dApp eth_sendTransaction params (all hex strings per EIP-1474). */
export interface DappTxParams {
  from: string;
  to?: string;
  value?: string;
  data?: string;
  gas?: string;
  gasLimit?: string;
  maxFeePerGas?: string;
  maxPriorityFeePerGas?: string;
  gasPrice?: string;
  nonce?: string;
  chainId?: string;
}

/** Gas limit headroom: estimates can be slightly low when state changes between estimate and mining. */
const GAS_BUFFER_PCT = 120n;

export class TransactionController {
  constructor(
    private networks: NetworkController,
    private tokens: TokenController,
    private activity: ActivityStore,
  ) {}

  /** Turns a wallet Send form into an ethers TransactionRequest. */
  async buildSend(req: SendRequest): Promise<{ tx: TransactionRequest; record: Omit<TxRecord, "hash" | "status" | "timestamp"> }> {
    const chainId = req.chainId ?? this.networks.chainId;
    if (!isAddress(req.to)) throw new WalletError("INVALID_ADDRESS", "Recipient is not a valid address");
    const from = getAddress(req.from);
    const to = getAddress(req.to);

    if (!req.token) {
      const network = this.networks.get(chainId);
      if (req.max) {
        const { tx, value } = await this.maxNative(from, to, chainId, req.gas);
        return {
          tx,
          record: { chainId, from, to, direction: from === to ? "self" : "out", token: null, symbol: network.nativeSymbol, decimals: network.nativeDecimals, value: value.toString() },
        };
      }
      const value = parseAmount(req.amount, network.nativeDecimals);
      return {
        tx: { from, to, value, chainId, ...gasFields(req.gas) },
        record: { chainId, from, to, direction: from === to ? "self" : "out", token: null, symbol: network.nativeSymbol, decimals: network.nativeDecimals, value: value.toString() },
      };
    }

    const token = (await this.tokens.find(req.token, chainId)) ?? (await this.tokens.lookup(req.token, chainId));
    const amount = req.max ? await this.tokenBalance(token.address, from, chainId) : parseAmount(req.amount, token.decimals);
    if (amount <= 0n) throw new WalletError("INSUFFICIENT_FUNDS", `No ${token.symbol} to send`);
    return {
      tx: { from, to: token.address, value: 0n, data: erc20.encodeFunctionData("transfer", [to, amount]), chainId, ...gasFields(req.gas) },
      record: { chainId, from, to, direction: from === to ? "self" : "out", token: token.address, symbol: token.symbol, decimals: token.decimals, value: amount.toString() },
    };
  }

  /** Gas + EIP-1559 fees. Falls back to legacy gasPrice on chains without 1559. */
  async quote(tx: TransactionRequest, chainId = this.networks.chainId): Promise<{ tx: TransactionRequest; fee: FeeQuote }> {
    const provider = this.networks.provider(chainId);
    const network = this.networks.get(chainId);
    const [gas, feeData] = await Promise.all([
      tx.gasLimit ? Promise.resolve(BigInt(tx.gasLimit)) : provider.estimateGas(tx).then((g) => (g * GAS_BUFFER_PCT) / 100n),
      provider.getFeeData(),
    ]);

    const priority = tx.maxPriorityFeePerGas != null ? BigInt(tx.maxPriorityFeePerGas) : feeData.maxPriorityFeePerGas;
    const maxFee = tx.maxFeePerGas != null ? BigInt(tx.maxFeePerGas) : feeData.maxFeePerGas;
    const filled: TransactionRequest = { ...tx, gasLimit: gas };

    let perGas: bigint;
    if (maxFee != null && priority != null) {
      filled.maxFeePerGas = maxFee;
      filled.maxPriorityFeePerGas = priority;
      filled.type = 2;
      perGas = maxFee;
    } else {
      perGas = tx.gasPrice != null ? BigInt(tx.gasPrice) : (feeData.gasPrice ?? 0n);
      filled.gasPrice = perGas;
      filled.type = 0;
    }

    const maxFeeWei = gas * perGas;
    // What it will most likely cost: gas without our safety margin, at today's gas price.
    const current = feeData.gasPrice != null && feeData.gasPrice < perGas ? feeData.gasPrice : perGas;
    const estimatedWei = (tx.gasLimit ? gas : (gas * 100n) / GAS_BUFFER_PCT) * current;
    return {
      tx: filled,
      fee: {
        gasLimit: gas.toString(),
        maxFeePerGas: (filled.maxFeePerGas ?? perGas).toString(),
        maxPriorityFeePerGas: (filled.maxPriorityFeePerGas ?? 0n).toString(),
        maxFeeWei: maxFeeWei.toString(),
        maxFeeFormatted: formatUnits(maxFeeWei, network.nativeDecimals),
        estimatedFeeFormatted: formatUnits(estimatedWei, network.nativeDecimals),
      },
    };
  }

  async estimateSend(req: SendRequest): Promise<FeeQuote> {
    const { tx, record } = await this.buildSend(req);
    const chainId = req.chainId ?? this.networks.chainId;
    const { tx: filled, fee } = await this.quote(tx, chainId).catch(async (err) => {
      throw await this.explainFailure(err, tx, chainId);
    });
    // Some nodes happily estimate unaffordable transfers; check funds ourselves.
    const problem = await this.checkFunds(filled, chainId);
    if (problem) throw problem;
    return { ...fee, amount: formatUnits(BigInt(record.value), record.decimals) };
  }

  /**
   * "Max" without a recipient yet: the full token balance, or the native balance minus the
   * fee of a plain transfer (gas estimated as a transfer to self).
   */
  async maxSendable(from: string, token: string | undefined, chainId = this.networks.chainId): Promise<MaxSendable> {
    const owner = getAddress(from);
    if (token) {
      const t = (await this.tokens.find(token, chainId)) ?? (await this.tokens.lookup(token, chainId));
      const raw = await this.tokenBalance(t.address, owner, chainId);
      return { amount: formatUnits(raw, t.decimals), raw: raw.toString(), symbol: t.symbol };
    }
    const network = this.networks.get(chainId);
    const { value } = await this.maxNative(owner, owner, chainId);
    return { amount: formatUnits(value, network.nativeDecimals), raw: value.toString(), symbol: network.nativeSymbol };
  }

  /**
   * Native "send everything": value = balance - gasLimit * maxFeePerGas. The gas limit and fee
   * caps are fixed into the transaction so the node can never see value + max fee > balance.
   * (With EIP-1559 the actual fee is usually lower; that small difference stays in the account.)
   */
  private async maxNative(from: string, to: string, chainId: number, gas?: GasOverride): Promise<{ tx: TransactionRequest; value: bigint }> {
    const provider = this.networks.provider(chainId);
    const network = this.networks.get(chainId);
    const [balance, { tx: priced }] = await Promise.all([
      provider.getBalance(from),
      // Gas for a value transfer does not depend on the amount; estimate with 0 so the node
      // does not reject the estimate for "insufficient funds".
      this.quote({ from, to, value: 0n, chainId, ...gasFields(gas) }, chainId),
    ]);
    const perGas = BigInt(priced.maxFeePerGas ?? priced.gasPrice ?? 0n);
    const reserve = BigInt(priced.gasLimit!) * perGas;
    const value = balance - reserve;
    if (value <= 0n) {
      throw new WalletError(
        "INSUFFICIENT_FUNDS",
        `Not enough ${network.nativeSymbol} to cover the network fee (${formatUnits(reserve, network.nativeDecimals)} ${network.nativeSymbol})`,
      );
    }
    return { tx: { ...priced, value }, value };
  }

  /**
   * Low / Market / Aggressive from the chain's own fee history (no gas API), plus how busy it is.
   * Falls back to gas-price tiers on chains without EIP-1559.
   */
  async gasOptions(chainId = this.networks.chainId): Promise<GasOptions> {
    const provider = this.networks.provider(chainId);
    const [history, latest, feeData] = await Promise.all([
      this.networks
        .rpcSend("eth_feeHistory", [`0x${FEE_HISTORY_BLOCKS.toString(16)}`, "latest", [...FEE_PERCENTILES]], chainId)
        .then((h) => h as FeeHistory)
        .catch(() => null),
      provider.getBlock("latest"),
      provider.getFeeData(),
    ]);
    let blockTimeSec = 2;
    if (latest && latest.number > FEE_HISTORY_BLOCKS) {
      const older = await provider.getBlock(latest.number - FEE_HISTORY_BLOCKS).catch(() => null);
      if (older) blockTimeSec = Math.max(1, (latest.timestamp - older.timestamp) / FEE_HISTORY_BLOCKS);
    }
    return computeGasOptions({
      chainId,
      history: feeData.maxFeePerGas == null ? { ...(history ?? { gasUsedRatio: [] }), baseFeePerGas: undefined } : history,
      blockTimeSec,
      fallbackPriority: feeData.maxPriorityFeePerGas ?? 1_000_000_000n,
      legacyGasPrice: feeData.gasPrice,
    });
  }

  /**
   * Nodes report failures in many technical ways ("missing revert data", "insufficient funds
   * for gas * price + value", "nonce too low"...). Work out the real cause from balances where
   * possible and return one plain-language WalletError.
   */
  async explainFailure(err: unknown, tx: TransactionRequest, chainId: number): Promise<Error> {
    if (err instanceof WalletError) return err;
    const raw = String((err as { shortMessage?: string; message?: string })?.shortMessage ?? (err as Error)?.message ?? err);
    const network = this.networks.get(chainId);
    const sym = network.nativeSymbol;
    const funds = await this.checkFunds(tx, chainId).catch(() => null);
    if (funds) return funds;
    if (/insufficient funds/i.test(raw)) return new WalletError("INSUFFICIENT_FUNDS", `Not enough ${sym} to cover the amount plus the network fee.`);
    if (/nonce too low|replacement transaction underpriced|already known/i.test(raw)) {
      return new WalletError("TX_WOULD_FAIL", "A previous transaction from this account is still being processed. Wait a moment and try again.");
    }
    if (/revert|CALL_EXCEPTION|missing revert data/i.test(raw)) {
      return new WalletError("TX_WOULD_FAIL", "The network says this transaction would fail. Check the address and amount, then try again.");
    }
    if (/timeout|fetch|network|ECONN|ENOTFOUND|failed to detect/i.test(raw)) {
      return new WalletError("NETWORK_ERROR", `Couldn't reach ${network.name}. Check your internet connection and try again.`);
    }
    return new WalletError("TX_WOULD_FAIL", "This transaction can't be sent right now. Please try again.");
  }

  /**
   * Can this account afford `tx`? (amount + the most the fee can cost, and for token transfers
   * the token amount.) Returns a plain-language error, or null when it is affordable.
   */
  async checkFunds(tx: TransactionRequest, chainId: number): Promise<WalletError | null> {
    const network = this.networks.get(chainId);
    const sym = network.nativeSymbol;
    const provider = this.networks.provider(chainId);
    const from = getAddress(String(tx.from));
    const isTokenTransfer = typeof tx.data === "string" && tx.data.startsWith(erc20.getFunction("transfer")!.selector);
    const [balance, feeData] = await Promise.all([
      provider.getBalance(from),
      tx.maxFeePerGas != null || tx.gasPrice != null ? Promise.resolve(null) : provider.getFeeData(),
    ]);
    const gas = tx.gasLimit != null ? BigInt(tx.gasLimit) : isTokenTransfer ? 65_000n : 21_000n;
    const perGas = BigInt(tx.maxFeePerGas ?? tx.gasPrice ?? feeData?.maxFeePerGas ?? feeData?.gasPrice ?? 0n);
    const fee = gas * perGas;
    const value = BigInt(tx.value ?? 0n);

    if (isTokenTransfer && tx.to) {
      const [, amount] = erc20.decodeFunctionData("transfer", String(tx.data)) as unknown as [string, bigint];
      const token = await this.tokens.find(String(tx.to), chainId);
      const have = await this.tokenBalance(String(tx.to), from, chainId);
      if (amount > have) return new WalletError("INSUFFICIENT_FUNDS", `You don't have enough ${token?.symbol ?? "tokens"} for this amount.`);
    }
    if (value > balance) return new WalletError("INSUFFICIENT_FUNDS", `You don't have enough ${sym} for this amount.`);
    if (value + fee > balance) {
      return new WalletError(
        "INSUFFICIENT_FUNDS",
        isTokenTransfer || value === 0n
          ? `Not enough ${sym} to pay the network fee (up to ${shortAmount(fee, network.nativeDecimals)} ${sym}). Add some ${sym} to this account first.`
          : `Not enough ${sym} left to pay the network fee (up to ${shortAmount(fee, network.nativeDecimals)} ${sym}). Send a smaller amount or use Max.`,
      );
    }
    return null;
  }

  private async tokenBalance(token: string, owner: string, chainId: number): Promise<bigint> {
    const c = new Contract(token, erc20, this.networks.provider(chainId));
    return BigInt(await c.getFunction("balanceOf")(owner));
  }

  /** Signs locally and broadcasts. Records the tx as pending in Activity. */
  async send(
    keyring: Keyring,
    tx: TransactionRequest,
    record: Omit<TxRecord, "hash" | "status" | "timestamp">,
    origin?: string,
  ): Promise<string> {
    const chainId = record.chainId;
    const provider = this.networks.provider(chainId);
    const { tx: filled } = await this.quote(tx, chainId).catch(async (err) => {
      throw await this.explainFailure(err, tx, chainId);
    });
    const problem = await this.checkFunds(filled, chainId);
    if (problem) throw problem;
    const from = getAddress(String(filled.from));
    filled.nonce ??= await this.nextNonce(from, chainId);
    filled.chainId = chainId;

    const signed = await keyring.signTransaction(from, filled);
    const response = await provider.broadcastTransaction(signed).catch(async (err) => {
      throw await this.explainFailure(err, filled, chainId);
    });

    await this.activity.upsert({
      ...record,
      hash: response.hash,
      status: "pending",
      nonce: Number(filled.nonce),
      timestamp: Date.now(),
      origin,
    });
    return response.hash;
  }

  /**
   * Next nonce = max(node's pending count, highest nonce we already used + 1).
   * Protects quick successive sends from nonce reuse when the node or a provider cache lags.
   */
  async nextNonce(from: string, chainId: number): Promise<number> {
    const network = await this.networks.provider(chainId).getTransactionCount(from, "pending");
    const local = (await this.activity.list(chainId, from))
      .filter((r) => r.direction !== "in" && (r.status === "pending" || r.status === "confirmed"))
      .map((r) => r.nonce)
      .filter((n): n is number => typeof n === "number");
    const nextLocal = local.length ? Math.max(...local) + 1 : 0;
    return Math.max(network, nextLocal);
  }

  /** Converts dApp eth_sendTransaction params into a TransactionRequest. */
  fromDappParams(p: DappTxParams, chainId: number): TransactionRequest {
    if (!p.from || !isAddress(p.from)) throw new WalletError("INVALID_ADDRESS", "Missing or invalid 'from'");
    if (p.to && !isAddress(p.to)) throw new WalletError("INVALID_ADDRESS", "Invalid 'to'");
    const big = (v?: string) => (v == null ? undefined : BigInt(v));
    return {
      from: getAddress(p.from),
      to: p.to ? getAddress(p.to) : null,
      value: big(p.value) ?? 0n,
      data: p.data ?? "0x",
      gasLimit: big(p.gas ?? p.gasLimit),
      maxFeePerGas: big(p.maxFeePerGas),
      maxPriorityFeePerGas: big(p.maxPriorityFeePerGas),
      gasPrice: big(p.gasPrice),
      // Like MetaMask: ignore a dApp-chosen nonce (it could replace one of the user's pending txs).
      chainId,
    };
  }

  dappRecord(tx: TransactionRequest, chainId: number): Omit<TxRecord, "hash" | "status" | "timestamp"> {
    const network = this.networks.get(chainId);
    const from = getAddress(String(tx.from));
    const to = tx.to ? getAddress(String(tx.to)) : "";
    return {
      chainId,
      from,
      to,
      direction: from === to ? "self" : "out",
      token: null,
      symbol: network.nativeSymbol,
      decimals: network.nativeDecimals,
      value: BigInt(tx.value ?? 0n).toString(),
    };
  }

  /**
   * Checks receipts for pending transactions. Call from an alarm / timer.
   * A transaction with no receipt whose nonce has since been used by another mined transaction
   * (replaced or cancelled from another wallet, or dropped) can never be mined: it becomes
   * "dropped" instead of staying pending forever (like MetaMask).
   */
  async refreshPending(chainId: number, owner: string): Promise<TxRecord[]> {
    const pending = await this.activity.pending(chainId, owner);
    if (!pending.length) return [];
    const provider = this.networks.provider(chainId);
    const updated: TxRecord[] = [];
    let minedNonce: number | undefined;
    for (const r of pending) {
      let receipt = await provider.getTransactionReceipt(r.hash);
      let status: TxRecord["status"] | null = receipt ? (receipt.status === 1 ? "confirmed" : "failed") : null;
      if (!status && r.nonce !== undefined) {
        minedNonce ??= await provider.getTransactionCount(r.from, "latest");
        if (minedNonce > r.nonce) {
          // Ask once more: ours may have been mined between the two calls.
          receipt = await provider.getTransactionReceipt(r.hash);
          status = receipt ? (receipt.status === 1 ? "confirmed" : "failed") : "dropped";
        }
      }
      if (!status) continue;
      const next: TxRecord = { ...r, status };
      await this.activity.upsert(next, owner);
      updated.push(next);
    }
    return updated;
  }

  async waitFor(hash: string, chainId: number, owner: string, timeoutMs = 120_000): Promise<TxRecord | undefined> {
    const provider = this.networks.provider(chainId);
    await provider.waitForTransaction(hash, 1, timeoutMs);
    await this.refreshPending(chainId, owner);
    return (await this.activity.list(chainId, owner)).find((r) => r.hash === hash);
  }
}

/** Turns a fee override into TransactionRequest fields, rejecting impossible combinations. */
function gasFields(g?: GasOverride): Partial<TransactionRequest> {
  if (!g) return {};
  const big = (v: string | undefined, what: string) => {
    if (v == null || v === "") return undefined;
    if (!/^\d+$/.test(String(v))) throw new WalletError("INVALID_AMOUNT", `${what} must be a whole number`);
    return BigInt(v);
  };
  const maxFeePerGas = big(g.maxFeePerGas, "Max fee");
  const maxPriorityFeePerGas = big(g.maxPriorityFeePerGas, "Priority fee");
  const gasPrice = big(g.gasPrice, "Gas price");
  const gasLimit = big(g.gasLimit, "Gas limit");
  if (maxFeePerGas !== undefined && maxPriorityFeePerGas !== undefined && maxPriorityFeePerGas > maxFeePerGas) {
    throw new WalletError("INVALID_AMOUNT", "Priority fee can't be higher than the max fee");
  }
  if (gasLimit !== undefined && gasLimit < 21_000n) throw new WalletError("INVALID_AMOUNT", "Gas limit must be at least 21,000");
  const out: Partial<TransactionRequest> = {};
  if (gasPrice !== undefined && maxFeePerGas === undefined) out.gasPrice = gasPrice;
  if (maxFeePerGas !== undefined) out.maxFeePerGas = maxFeePerGas;
  if (maxPriorityFeePerGas !== undefined) out.maxPriorityFeePerGas = maxPriorityFeePerGas;
  if (gasLimit !== undefined) out.gasLimit = gasLimit;
  return out;
}

/** "0.001271843..." -> "0.0013" (2 significant digits for small fees, max 6 decimals). */
function shortAmount(wei: bigint, decimals: number): string {
  const n = Number(formatUnits(wei, decimals));
  if (n === 0) return "0";
  if (n < 0.000001) return "<0.000001";
  return n >= 1 ? n.toFixed(4).replace(/\.?0+$/, "") : Number(n.toPrecision(2)).toString();
}

function parseAmount(amount: string, decimals: number): bigint {
  const trimmed = amount.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) throw new WalletError("INVALID_AMOUNT", "Amount must be a positive number");
  let value: bigint;
  try {
    value = parseUnits(trimmed, decimals);
  } catch {
    throw new WalletError("INVALID_AMOUNT", `Too many decimal places (max ${decimals})`);
  }
  if (value <= 0n) throw new WalletError("INVALID_AMOUNT", "Amount must be greater than zero");
  return value;
}

export const hexQuantity = (v: bigint | number) => toBeHex(v);
