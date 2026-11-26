import { defineContentScript } from "wxt/utils/define-content-script";
import { TO_BRIDGE, TO_INPAGE, type BackgroundToPage } from "../lib/protocol";

/**
 * MAIN-world script: the EIP-1193 provider dApps talk to.
 * Runs in the page's own JS context, so it must never hold secrets — it only forwards requests.
 * Announced via EIP-6963 so it coexists with MetaMask instead of fighting over window.ethereum.
 */
export default defineContentScript({
  matches: ["<all_urls>"],
  runAt: "document_start",
  world: "MAIN",
  main() {
    type Listener = (...args: unknown[]) => void;
    const targetOrigin = window.location.origin === "null" ? "*" : window.location.origin;

    class AcfProvider {
      readonly isAcfWallet = true;
      chainId: string | null = null;
      selectedAddress: string | null = null;
      #nextId = 1;
      #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
      #listeners = new Map<string, Set<Listener>>();

      constructor() {
        window.addEventListener("message", (event) => {
          if (event.source !== window) return;
          const msg = event.data as ({ target?: string } & BackgroundToPage) | undefined;
          if (msg?.target !== TO_INPAGE) return;
          if (msg.type === "response") {
            const p = this.#pending.get(msg.id);
            if (!p) return;
            this.#pending.delete(msg.id);
            if ("error" in msg) p.reject(Object.assign(new Error(msg.error.message), msg.error));
            else p.resolve(msg.result);
          } else if (msg.type === "event") {
            if (msg.event === "accountsChanged") this.selectedAddress = (msg.data as string[])[0] ?? null;
            if (msg.event === "chainChanged") this.chainId = msg.data as string;
            this.#emit(msg.event, msg.data);
          }
        });

        this.request({ method: "eth_chainId" })
          .then((chainId) => {
            this.chainId = chainId as string;
            this.#emit("connect", { chainId });
          })
          .catch(() => {});
      }

      request(args: { method: string; params?: unknown[] | Record<string, unknown> }): Promise<unknown> {
        if (!args || typeof args !== "object" || typeof args.method !== "string") {
          return Promise.reject(Object.assign(new Error("Invalid request"), { code: -32600 }));
        }
        const id = this.#nextId++;
        return new Promise((resolve, reject) => {
          this.#pending.set(id, {
            resolve: (v) => {
              if (args.method === "eth_requestAccounts" || args.method === "eth_accounts") {
                this.selectedAddress = (v as string[])[0] ?? null;
              }
              resolve(v);
            },
            reject,
          });
          window.postMessage({ target: TO_BRIDGE, id, payload: { method: args.method, params: args.params } }, targetOrigin);
        });
      }

      on(event: string, listener: Listener) {
        if (!this.#listeners.has(event)) this.#listeners.set(event, new Set());
        this.#listeners.get(event)!.add(listener);
        return this;
      }

      removeListener(event: string, listener: Listener) {
        this.#listeners.get(event)?.delete(listener);
        return this;
      }

      off(event: string, listener: Listener) {
        return this.removeListener(event, listener);
      }

      isConnected() {
        return true;
      }

      /** Legacy (pre-EIP-1193) dApps. */
      enable() {
        return this.request({ method: "eth_requestAccounts" });
      }

      #emit(event: string, data: unknown) {
        for (const l of this.#listeners.get(event) ?? []) {
          try {
            l(data);
          } catch (err) {
            console.error(err);
          }
        }
      }
    }

    const provider = new AcfProvider();

    // EIP-6963 multi-wallet discovery
    const info = Object.freeze({
      uuid: crypto.randomUUID(),
      name: "ACF Wallet",
      rdns: "com.acfwallet", // TODO: set to your real reverse-DNS id
      icon:
        "data:image/svg+xml;base64," +
        btoa(
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#4f46e5"/><text x="16" y="21" font-size="12" font-family="Arial" font-weight="700" fill="#fff" text-anchor="middle">ACF</text></svg>',
        ),
    });
    const announce = () =>
      window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info, provider }) }));
    window.addEventListener("eip6963:requestProvider", announce);
    announce();

    // Legacy window.ethereum: only if no other wallet claimed it.
    const w = window as unknown as { ethereum?: unknown; acfWallet?: unknown };
    w.acfWallet = provider;
    if (!w.ethereum) {
      Object.defineProperty(window, "ethereum", { value: provider, configurable: true, writable: false });
      window.dispatchEvent(new Event("ethereum#initialized"));
    }
  },
});
