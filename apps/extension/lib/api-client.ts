import type { WalletApi, WalletEvent } from "@acf/core";
import { browser } from "wxt/browser";
import type { ApiResponseMsg, UiEventMsg } from "./protocol";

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
 * Typed client for extension pages (popup, approval window, later the React app).
 *   const accounts = await api.getAccounts();
 * Each call is forwarded to the service worker, which runs the real wallet.
 */
export const api = new Proxy({} as WalletApi, {
  get: (_target, method: string) =>
    async (...args: unknown[]) => {
      const res = (await browser.runtime.sendMessage({ type: "acf-api", method, args })) as ApiResponseMsg | undefined;
      if (!res) throw new ApiError("No response from the wallet service worker");
      if (!res.ok) {
        // The popup/side panel is newer than the running background (an unpacked extension's pages
        // load fresh from disk, the service worker keeps running old code until it is reloaded).
        if (res.error.name === "UnknownMethod") {
          throw new ApiError("ACF Wallet was just updated. Reload it on the extensions page (↻), then try again.", "NEEDS_RELOAD");
        }
        throw new ApiError(res.error.message, res.error.code);
      }
      return res.result;
    },
});

/** Subscribe to wallet events (state changes, new approvals) pushed from the service worker. */
export function onWalletEvent(listener: (e: WalletEvent) => void): () => void {
  const handler = (msg: unknown) => {
    const m = msg as UiEventMsg;
    if (m?.type === "acf-event") listener(m.event as WalletEvent);
  };
  browser.runtime.onMessage.addListener(handler);
  return () => browser.runtime.onMessage.removeListener(handler);
}
