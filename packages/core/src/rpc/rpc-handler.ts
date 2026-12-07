import { AbiCoder, getAddress, isAddress, isHexString, toUtf8String } from "ethers";
import { hasDeceptiveChars, sanitizeLabel } from "../sanitize";
import { ProviderRpcError, WalletError, rpcErrors } from "../errors";
import { parseChainId, toHexChainId } from "../network/networks";
import type { DappTxParams } from "../tx/transaction-controller";
import type { Eip1193Request, NetworkConfig, TxRecord } from "../types";
import type { AcfWallet } from "../wallet";

/** Read-only methods forwarded to the RPC node unchanged. */
const PASSTHROUGH = new Set([
  "eth_blockNumber",
  "eth_call",
  "eth_estimateGas",
  "eth_feeHistory",
  "eth_gasPrice",
  "eth_getBalance",
  "eth_getBlockByHash",
  "eth_getBlockByNumber",
  "eth_getBlockTransactionCountByHash",
  "eth_getBlockTransactionCountByNumber",
  "eth_getCode",
  "eth_getLogs",
  "eth_getStorageAt",
  "eth_getTransactionByHash",
  "eth_getTransactionCount",
  "eth_getTransactionReceipt",
  "eth_maxPriorityFeePerGas",
  "eth_syncing",
]);

/** Refused on purpose: blind hash signing is the classic drainer vector. */
const BLOCKED = new Set(["eth_sign", "eth_signTransaction", "eth_signTypedData", "eth_signTypedData_v1", "eth_signTypedData_v3"]);

export async function handleRpcRequest(wallet: AcfWallet, origin: string, req: Eip1193Request): Promise<unknown> {
  try {
    return await route(wallet, origin, req);
  } catch (err) {
    throw toProviderError(err);
  }
}

async function route(wallet: AcfWallet, origin: string, { method, params }: Eip1193Request): Promise<unknown> {
  if (typeof method !== "string" || !method) throw rpcErrors.invalidParams("Missing method");
  const args = Array.isArray(params) ? params : params === undefined ? [] : [params];
  const chainId = wallet.networks.chainId;

  if (BLOCKED.has(method)) throw rpcErrors.unsupportedMethod(method);
  if (PASSTHROUGH.has(method)) return wallet.networks.rpcSend(method, args);

  switch (method) {
    case "eth_chainId":
      return toHexChainId(chainId);
    case "net_version":
      return String(chainId);

    case "eth_accounts":
      return wallet.visibleAccounts(origin);

    case "eth_requestAccounts":
      return requestAccounts(wallet, origin);

    case "wallet_requestPermissions": {
      const accounts = await requestAccounts(wallet, origin);
      return [permissionObject(accounts)];
    }
    case "wallet_getPermissions": {
      const accounts = wallet.visibleAccounts(origin);
      return accounts.length ? [permissionObject(accounts)] : [];
    }
    case "wallet_revokePermissions":
      await wallet.disconnectSite(origin);
      return null;

    case "personal_sign":
      return personalSign(wallet, origin, args);

    case "eth_signTypedData_v4":
      return signTypedDataV4(wallet, origin, args);

    case "eth_sendTransaction":
      return sendTransaction(wallet, origin, args);

    case "wallet_switchEthereumChain":
      return switchChain(wallet, origin, args);

    case "wallet_addEthereumChain":
      return addChain(wallet, origin, args);

    case "wallet_watchAsset":
      return watchAsset(wallet, origin, args);

    case "web3_clientVersion":
      return "PIKS/0.1.0";

    default:
      throw rpcErrors.unsupportedMethod(method);
  }
}

function permissionObject(accounts: string[]) {
  return {
    parentCapability: "eth_accounts",
    caveats: [{ type: "restrictReturnedAccounts", value: accounts }],
    date: Date.now(),
  };
}

async function requestAccounts(wallet: AcfWallet, origin: string): Promise<string[]> {
  const existing = wallet.visibleAccounts(origin);
  if (existing.length) return existing;

  const decision = await wallet.approvals.request(origin, "connect", {});
  if (!decision.approved) throw rpcErrors.userRejected();

  const keyring = wallet.requireKeyring();
  const state = await wallet.getState();
  const chosen = (decision.data?.accounts as string[] | undefined)?.filter((a) => isAddress(a) && keyring.has(a));
  const accounts = chosen?.length ? chosen : state.selectedAddress ? [state.selectedAddress] : [];
  if (!accounts.length) throw rpcErrors.userRejected();

  await wallet.permissions.grant(origin, accounts);
  const visible = wallet.visibleAccounts(origin);
  wallet.emitInternal({ type: "accountsChanged", origin, accounts: visible });
  return visible;
}

function assertPermitted(wallet: AcfWallet, origin: string, address: unknown): string {
  if (typeof address !== "string" || !isAddress(address)) throw rpcErrors.invalidParams("Invalid address");
  if (!wallet.permissions.isPermitted(origin, address)) throw rpcErrors.unauthorized();
  return getAddress(address);
}

async function personalSign(wallet: AcfWallet, origin: string, args: unknown[]): Promise<string> {
  let [data, address] = args as [string, string];
  // Some dApps send [address, data]
  if (isAddress(data) && !isAddress(address)) [data, address] = [address, data];
  if (typeof data !== "string") throw rpcErrors.invalidParams("Message must be a string");
  const from = assertPermitted(wallet, origin, address);

  const shown = displayMessage(data);
  const decision = await wallet.approvals.request(origin, "sign_message", {
    from,
    message: data,
    display: shown.text,
    warnings: shown.warning ? [shown.warning] : [],
  });
  if (!decision.approved) throw rpcErrors.userRejected();
  return wallet.requireKeyring().signMessage(from, data);
}

async function signTypedDataV4(wallet: AcfWallet, origin: string, args: unknown[]): Promise<string> {
  const [address, raw] = args as [string, unknown];
  const from = assertPermitted(wallet, origin, address);
  let typed: { domain?: Record<string, unknown>; types?: Record<string, unknown>; message?: Record<string, unknown>; primaryType?: string };
  try {
    typed = typeof raw === "string" ? JSON.parse(raw) : (raw as typeof typed);
  } catch {
    throw rpcErrors.invalidParams("Typed data must be valid JSON");
  }
  if (!typed?.domain || !typed.types || !typed.message) throw rpcErrors.invalidParams("Typed data needs domain, types and message");

  const domainChain = parseChainId(typed.domain.chainId);
  if (domainChain && domainChain !== wallet.networks.chainId) {
    throw rpcErrors.invalidParams(`Typed data is for chain ${domainChain} but the wallet is on ${wallet.networks.chainId}`);
  }

  const decision = await wallet.approvals.request(origin, "sign_typed_data", {
    from,
    primaryType: typed.primaryType ?? null,
    domain: typed.domain,
    message: typed.message,
    warnings: trustedOrigin(origin) ? [] : typedDataWarnings(typed.primaryType, typed.message),
  });
  if (!decision.approved) throw rpcErrors.userRejected();
  return wallet.requireKeyring().signTypedData(from, typed as never);
}

async function sendTransaction(wallet: AcfWallet, origin: string, args: unknown[]): Promise<string> {
  const p = args[0] as DappTxParams | undefined;
  if (!p || typeof p !== "object") throw rpcErrors.invalidParams("Missing transaction");
  assertPermitted(wallet, origin, p.from);
  const chainId = wallet.networks.chainId;
  if (p.chainId && parseChainId(p.chainId) !== chainId) {
    throw rpcErrors.invalidParams(`Transaction is for chain ${p.chainId} but the wallet is on ${toHexChainId(chainId)}`);
  }

  const tx = wallet.tx.fromDappParams(p, chainId);
  let fee: unknown = null;
  let estimateError: string | null = null;
  try {
    const q = await wallet.tx.quote(tx, chainId);
    fee = q.fee;
    estimateError = (await wallet.tx.checkFunds(q.tx, chainId).catch(() => null))?.message ?? null;
  } catch (err) {
    // Show the user, in plain words, that the tx will likely fail instead of hiding the request.
    estimateError = (await wallet.tx.explainFailure(err, tx, chainId)).message;
  }

  const data = tx.data ? String(tx.data) : "0x";
  const [nonce, tokenApproval, tokenTransfer] = await Promise.all([
    wallet.tx.nextNonce(getAddress(String(tx.from)), chainId).catch(() => null),
    tokenApprovalDetails(wallet, tx.to ? String(tx.to) : null, data, chainId),
    tokenTransferDetails(wallet, tx.to ? String(tx.to) : null, data, chainId),
  ]);

  const decision = await wallet.approvals.request(origin, "send_transaction", {
    nonce,
    tokenApproval,
    from: tx.from,
    to: tx.to ?? null,
    value: (tx.value ?? 0n).toString(),
    data: tx.data ?? "0x",
    chainId,
    fee,
    estimateError,
    warnings: trustedOrigin(origin) ? [] : txWarnings(tx.data ? String(tx.data) : "0x"),
  });
  if (!decision.approved) throw rpcErrors.userRejected();
  return wallet.tx.send(wallet.requireKeyring(), tx, activityRecord(wallet.tx.dappRecord(tx, chainId), data, tokenApproval, tokenTransfer), origin);
}

async function switchChain(wallet: AcfWallet, origin: string, args: unknown[]): Promise<null> {
  const target = parseChainId((args[0] as { chainId?: unknown })?.chainId);
  if (!target) throw rpcErrors.invalidParams("Invalid chainId");
  if (target === wallet.networks.chainId) return null;
  const network = wallet.networks.find(target);
  if (!network) throw rpcErrors.unrecognizedChain(toHexChainId(target));

  const decision = await wallet.approvals.request(origin, "switch_chain", { chainId: target, name: network.name });
  if (!decision.approved) throw rpcErrors.userRejected();
  await wallet.switchNetwork(target);
  return null;
}

async function addChain(wallet: AcfWallet, origin: string, args: unknown[]): Promise<null> {
  const p = args[0] as {
    chainId?: string;
    chainName?: string;
    rpcUrls?: string[];
    nativeCurrency?: { symbol?: string; decimals?: number };
    blockExplorerUrls?: string[];
  };
  const chainId = parseChainId(p?.chainId);
  if (!chainId) throw rpcErrors.invalidParams("Invalid chainId");
  if (wallet.networks.find(chainId)) return switchChain(wallet, origin, [{ chainId: p.chainId }]);

  const https = (u: unknown): u is string => typeof u === "string" && /^https:\/\/[^\s"'<>]+$/i.test(u);
  const rpcUrls = (Array.isArray(p.rpcUrls) ? p.rpcUrls : []).filter(https).slice(0, 3);
  if (!rpcUrls.length) throw rpcErrors.invalidParams("At least one https RPC URL is required");
  const decimals = Number(p.nativeCurrency?.decimals ?? 18);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw rpcErrors.invalidParams("nativeCurrency.decimals must be an integer from 0 to 36");
  const symbol = sanitizeLabel(p.nativeCurrency?.symbol ?? "ETH", 11);
  if (!symbol) throw rpcErrors.invalidParams("nativeCurrency.symbol is required");
  const explorer = (Array.isArray(p.blockExplorerUrls) ? p.blockExplorerUrls : []).find(https);
  const config: NetworkConfig = {
    chainId,
    name: sanitizeLabel(p.chainName, 64) || `Chain ${chainId}`,
    rpcUrls,
    nativeSymbol: symbol,
    nativeDecimals: decimals,
    explorerUrl: explorer,
  };

  const decision = await wallet.approvals.request(origin, "add_chain", { ...config });
  if (!decision.approved) throw rpcErrors.userRejected();
  await wallet.networks.add(config);
  await wallet.switchNetwork(chainId);
  return null;
}

async function watchAsset(wallet: AcfWallet, origin: string, args: unknown[]): Promise<boolean> {
  const p = (Array.isArray(args) && args.length === 1 ? args[0] : args) as { type?: string; options?: { address?: string } };
  if (p?.type !== "ERC20") throw rpcErrors.invalidParams("Only ERC20 assets are supported");
  const address = p.options?.address;
  if (!address || !isAddress(address)) throw rpcErrors.invalidParams("Invalid token address");
  // Use on-chain metadata, not what the site claims.
  const token = await wallet.tokens.lookup(address);
  const decision = await wallet.approvals.request(origin, "watch_asset", { ...token });
  if (!decision.approved) throw rpcErrors.userRejected();
  await wallet.tokens.import(address);
  return true;
}

/**
 * What to show for personal_sign. Hex that decodes to clean text is shown as text; text with
 * hidden / direction-changing characters is shown as raw hex with a warning, so a site cannot
 * make the message look different from what is signed.
 */
function displayMessage(data: string): { text: string; warning?: string } {
  let text = data;
  if (isHexString(data)) {
    try {
      text = toUtf8String(data);
    } catch {
      return { text: data }; // binary data: show hex
    }
  }
  if (hasDeceptiveChars(text.replace(/[\t\n\r]/g, ""))) {
    const hex = isHexString(data) ? data : `0x${[...new TextEncoder().encode(data)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
    return {
      text: hex,
      warning: "This message contains hidden or direction-changing characters, so it is shown as raw data. Only sign if you trust this site.",
    };
  }
  return { text };
}

/**
 * For approve / increaseAllowance on an ERC-20: the token (read from the contract), spender and
 * amount, so the approval window can show a "Spending cap request". null for anything else.
 */
/**
 * What the activity list should say for a dApp transaction (like MetaMask): an ERC-20 approve is
 * "Approved spending cap", an ERC-20 transfer is a token send with its real amount and recipient,
 * any other call is "Contract interaction", no data is a plain send.
 */
function activityRecord(
  base: Omit<TxRecord, "hash" | "status" | "timestamp">,
  data: string,
  approval: Awaited<ReturnType<typeof tokenApprovalDetails>>,
  transfer: Awaited<ReturnType<typeof tokenTransferDetails>>,
): Omit<TxRecord, "hash" | "status" | "timestamp"> {
  if (approval) return { ...base, kind: "approve", approvedToken: { address: approval.token.address, symbol: approval.token.symbol } };
  if (transfer && BigInt(base.value) === 0n) {
    return {
      ...base,
      kind: "send",
      to: transfer.to,
      direction: transfer.to.toLowerCase() === base.from.toLowerCase() ? "self" : "out",
      token: transfer.token.address,
      symbol: transfer.token.symbol,
      decimals: transfer.token.decimals,
      value: transfer.amount,
    };
  }
  return { ...base, kind: data.length > 2 ? "contract" : "send" };
}

/** ERC-20 transfer(to, amount) sent by a dApp: the token, recipient and amount; else null. */
async function tokenTransferDetails(wallet: AcfWallet, to: string | null, data: string, chainId: number) {
  if (!to || data.slice(0, 10).toLowerCase() !== "0xa9059cbb" || data.length !== 10 + 128) return null;
  try {
    const [recipient, amount] = AbiCoder.defaultAbiCoder().decode(["address", "uint256"], "0x" + data.slice(10)) as unknown as [string, bigint];
    const token = (await wallet.tokens.find(to, chainId)) ?? (await wallet.tokens.lookup(to, chainId));
    return { token: { address: token.address, symbol: token.symbol, decimals: token.decimals }, to: getAddress(recipient), amount: amount.toString() };
  } catch {
    return null; // not an ERC-20: shown as a contract interaction
  }
}

async function tokenApprovalDetails(wallet: AcfWallet, to: string | null, data: string, chainId: number) {
  const sel = data.slice(0, 10).toLowerCase();
  if (!to || (sel !== "0x095ea7b3" && sel !== "0x39509351")) return null;
  try {
    const [spender, amount] = AbiCoder.defaultAbiCoder().decode(["address", "uint256"], "0x" + data.slice(10)) as unknown as [string, bigint];
    const token = await wallet.tokens.lookup(to, chainId);
    return {
      token: { address: token.address, symbol: token.symbol, decimals: token.decimals },
      spender: getAddress(spender),
      amount: amount.toString(),
      unlimited: amount >= UNLIMITED,
      increase: sel === "0x39509351",
    };
  } catch {
    return null; // not a real ERC-20 (e.g. an NFT approve): shown as a normal transaction
  }
}

/**
 * Alance Finance's own sites. Their approvals and permits are expected, so the generic
 * "scam sites use these" warnings are not shown there. Exact origins only (https, exact host):
 * look-alike domains and other subdomains still get every warning.
 */
export const TRUSTED_ORIGINS: ReadonlySet<string> = new Set([
  "https://alancefinance.com",
  "https://www.alancefinance.com",
  "https://dev.alancefinance.com",
]);

export function trustedOrigin(origin: string): boolean {
  return TRUSTED_ORIGINS.has(origin);
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const UNLIMITED = 2n ** 128n;

/** Plain-language warnings for the classic wallet-drainer transactions. */
export function txWarnings(data: string): string[] {
  const sel = data.slice(0, 10).toLowerCase();
  const coder = AbiCoder.defaultAbiCoder();
  try {
    if (sel === "0x095ea7b3" || sel === "0x39509351") {
      const [spender, amount] = coder.decode(["address", "uint256"], "0x" + data.slice(10)) as unknown as [string, bigint];
      if (amount === 0n) return [];
      return amount >= UNLIMITED
        ? [`Unlimited token approval: ${short(spender)} could move ALL of this token from your account at any time. Only approve contracts you trust.`]
        : [`Token approval: ${short(spender)} will be allowed to spend tokens from your account.`];
    }
    if (sel === "0xa22cb465") {
      const [operator, approved] = coder.decode(["address", "bool"], "0x" + data.slice(10)) as unknown as [string, boolean];
      return approved ? [`This gives ${short(operator)} control of ALL your NFTs in this collection. Scam sites often ask for this.`] : [];
    }
  } catch {
    // Not decodable: no specific warning.
  }
  return [];
}

const PERMIT_TYPES = new Set(["Permit", "PermitSingle", "PermitBatch", "PermitTransferFrom", "PermitBatchTransferFrom", "PermitWitnessTransferFrom"]);

export function typedDataWarnings(primaryType: unknown, message: Record<string, unknown> | undefined): string[] {
  const type = String(primaryType ?? "");
  if (PERMIT_TYPES.has(type)) {
    const spender = typeof message?.spender === "string" && isAddress(message.spender) ? short(message.spender) : "the requester";
    return [`This is a token permit: signing lets ${spender} move your tokens without another confirmation. Scam sites use these to drain wallets. Only sign if you trust this site.`];
  }
  if (/order/i.test(type)) return ["This signature creates a marketplace order that can transfer your assets. Check what you are selling and the price."];
  return [];
}

function toProviderError(err: unknown): ProviderRpcError {
  if (err instanceof ProviderRpcError) return err;
  if (err instanceof WalletError) {
    if (err.code === "LOCKED") return rpcErrors.unauthorized("Wallet is locked");
    if (err.code === "INVALID_ADDRESS" || err.code === "INVALID_AMOUNT") return rpcErrors.invalidParams(err.message);
    return rpcErrors.internal(err.message);
  }
  const e = err as { code?: unknown; message?: string; error?: { code?: number; message?: string; data?: unknown } };
  if (e?.error && typeof e.error.code === "number") return new ProviderRpcError(e.error.code, e.error.message ?? "RPC error", e.error.data);
  return rpcErrors.internal(e?.message ?? "Internal error");
}
