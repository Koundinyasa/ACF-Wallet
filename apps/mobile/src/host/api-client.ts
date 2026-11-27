import { isWalletApiMethod, type WalletApi, type WalletEvent } from "@acf/core";
import { touch, walletReady } from "./wallet";

/** Mobile version of apps/extension/lib/api-client.ts: same exports, same behaviour. */

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly code?: string | number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * Plain-JSON copy. In the extension every argument, result and event crosses a message channel,
 * so the screens never hold the wallet's own objects. Copying keeps that contract here.
 */
const plain = <T>(v: T): T => (v === undefined ? (null as T) : (JSON.parse(JSON.stringify(v)) as T));

/**
 * Typed wallet API for the screens:
 *   const accounts = await api.getAccounts();
 * Only methods in WALLET_API_METHODS can be called, as in the extension's background.
 */
export const api = new Proxy({} as WalletApi, {
  get: (_target, method) => {
    // Keep `api` from looking like a Promise (`await api` reads `then`).
    if (typeof method !== "string" || method === "then") return undefined;
    return async (...args: unknown[]) => {
      if (!isWalletApiMethod(method)) throw new ApiError(`Unknown method ${method}`, "UnknownMethod");
      const wallet = await walletReady;
      const fn = wallet[method] as (...a: unknown[]) => Promise<unknown>;
      try {
        const result = await fn.apply(wallet, plain(args));
        touch();
        return plain(result);
      } catch (err) {
        const e = err as { code?: string | number; message?: string };
        throw new ApiError(e?.message ?? String(err), e?.code);
      }
    };
  },
});

/** Subscribe to wallet events (state changes, approvals). Delivered asynchronously, like messages. */
export function onWalletEvent(listener: (e: WalletEvent) => void): () => void {
  let off: (() => void) | null = null;
  let cancelled = false;
  void walletReady.then((wallet) => {
    if (cancelled) return;
    off = wallet.on((e) => {
      const copy = plain(e);
      setTimeout(() => listener(copy), 0);
    });
  });
  return () => {
    cancelled = true;
    off?.();
  };
}
