import { browser, type Browser } from "wxt/browser";
import { defineContentScript } from "wxt/utils/define-content-script";
import { PROVIDER_PORT, TO_BRIDGE, TO_INPAGE, type BackgroundToPage } from "../lib/protocol";

/**
 * ISOLATED-world bridge. Relays requests from the page's provider to the service worker
 * and responses/events back. Holds no secrets and makes no decisions.
 */
export default defineContentScript({
  matches: ["<all_urls>"],
  runAt: "document_start",
  main() {
    const targetOrigin = window.location.origin === "null" ? "*" : window.location.origin;
    const inFlight = new Set<number>();
    let port: Browser.runtime.Port | null = null;

    const toPage = (msg: BackgroundToPage) => window.postMessage({ target: TO_INPAGE, ...msg }, targetOrigin);

    function connect(): Browser.runtime.Port {
      const p = browser.runtime.connect({ name: PROVIDER_PORT });
      p.onMessage.addListener((msg: BackgroundToPage) => {
        if (msg.type === "response") inFlight.delete(msg.id);
        toPage(msg);
      });
      p.onDisconnect.addListener(() => {
        port = null;
        // The service worker restarted: fail in-flight requests so the dApp can retry.
        for (const id of inFlight) {
          toPage({ type: "response", id, error: { code: 4900, message: "Wallet disconnected, please retry" } });
        }
        inFlight.clear();
      });
      return p;
    }

    window.addEventListener("message", (event) => {
      if (event.source !== window) return;
      const data = event.data as { target?: string; id?: unknown; payload?: { method?: unknown; params?: unknown } };
      if (data?.target !== TO_BRIDGE || typeof data.id !== "number" || typeof data.payload?.method !== "string") return;
      try {
        port ??= connect();
        inFlight.add(data.id);
        port.postMessage({ type: "request", id: data.id, payload: { method: data.payload.method, params: data.payload.params } });
      } catch {
        // PIKS was updated or reloaded while this page was open: this old script can no longer
        // reach it. Answer instead of leaving the dApp waiting forever.
        inFlight.delete(data.id);
        port = null;
        toPage({ type: "response", id: data.id, error: { code: 4900, message: "PIKS was updated. Refresh this page to reconnect." } });
      }
    });

    try {
      port = connect();
    } catch {
      port = null; // extension context gone; requests get the "refresh this page" answer
    }
  },
});
