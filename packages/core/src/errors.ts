/** Wallet-internal error with a stable code the UI can switch on. */
export class WalletError extends Error {
  constructor(
    public readonly code:
      | "NOT_INITIALIZED"
      | "ALREADY_INITIALIZED"
      | "LOCKED"
      | "WRONG_PASSWORD"
      | "WEAK_PASSWORD"
      | "INVALID_PHRASE"
      | "DUPLICATE_WALLET"
      | "INVALID_PRIVATE_KEY"
      | "INVALID_ADDRESS"
      | "INVALID_AMOUNT"
      | "UNKNOWN_ACCOUNT"
      | "UNKNOWN_NETWORK"
      | "UNKNOWN_APPROVAL"
      | "BACKUP_MISMATCH"
      | "VAULT_CORRUPT"
      | "TOKEN_LOOKUP_FAILED"
      | "INSUFFICIENT_FUNDS"
      | "NETWORK_ERROR"
      | "TX_WOULD_FAIL"
      | "PASSKEY_INVALID"
      | "PASSKEY_NOT_ENABLED"
      | "DEVICE_KEY_INVALID"
      | "DEVICE_UNLOCK_NOT_ENABLED"
      | "NOT_SUPPORTED"
      | "TOO_MANY_ATTEMPTS"
      | "INVALID_CONTACT"
      | "UNKNOWN_CONTACT",
    message: string,
  ) {
    super(message);
    this.name = "WalletError";
  }
}

/** EIP-1193 provider error returned to dApps. */
export class ProviderRpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message);
    this.name = "ProviderRpcError";
  }

  toJSON() {
    return { code: this.code, message: this.message, data: this.data };
  }
}

export const rpcErrors = {
  userRejected: () => new ProviderRpcError(4001, "User rejected the request."),
  unauthorized: (msg = "The requested account and/or method has not been authorized by the user.") =>
    new ProviderRpcError(4100, msg),
  unsupportedMethod: (method: string) => new ProviderRpcError(4200, `Method not supported: ${method}`),
  unrecognizedChain: (chainId: string) =>
    new ProviderRpcError(4902, `Unrecognized chain ID ${chainId}. Try adding the chain using wallet_addEthereumChain first.`),
  invalidParams: (msg: string) => new ProviderRpcError(-32602, msg),
  internal: (msg: string) => new ProviderRpcError(-32603, msg),
  resourceUnavailable: (msg: string) => new ProviderRpcError(-32002, msg),
};
