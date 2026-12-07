/**
 * Message shapes between the four extension contexts:
 *
 *   page (inpage provider, MAIN world)
 *     ⇅ window.postMessage           target: "acf-bridge" / "acf-inpage"
 *   content script (ISOLATED world)
 *     ⇅ runtime Port "acf-provider"
 *   background service worker  ── holds the wallet
 *     ⇅ runtime.sendMessage         type: "acf-api" / "acf-event"
 *   popup + approval pages
 */

export const PROVIDER_PORT = "acf-provider";
/**
 * Opened by the approval window. Its pings keep the service worker running while a request waits
 * for the user: Chrome stops an idle MV3 service worker after ~30 s, and the waiting request (kept
 * in memory) would be lost with it.
 */
export const KEEPALIVE_PORT = "piks-keepalive";
export const KEEPALIVE_PING_MS = 20_000;

/**
 * Opened by the side panel (wallet or approval screen). Tells the background which window the
 * panel is in, so a dApp request in that window is shown in the panel instead of a second
 * approval window (like MetaMask). Its pings also keep the service worker alive.
 */
export const PANEL_PORT = "piks-panel";
export type PanelShowing = "wallet" | "approvals";
export type PanelToBackground = { type: "hello"; windowId: number; showing: PanelShowing } | { type: "ping" };
export type BackgroundToPanel = { type: "show-approvals" };
export const TO_BRIDGE = "acf-bridge";
export const TO_INPAGE = "acf-inpage";

export interface ProviderRequestMsg {
  type: "request";
  id: number;
  payload: { method: string; params?: unknown[] | Record<string, unknown> };
}

export type ProviderResponseMsg =
  | { type: "response"; id: number; result: unknown }
  | { type: "response"; id: number; error: { code: number; message: string; data?: unknown } };

export interface ProviderEventMsg {
  type: "event";
  event: "accountsChanged" | "chainChanged" | "connect" | "disconnect";
  data: unknown;
}

export type BackgroundToPage = ProviderResponseMsg | ProviderEventMsg;

export interface ApiRequestMsg {
  type: "acf-api";
  method: string;
  args: unknown[];
}

export type ApiResponseMsg =
  | { ok: true; result: unknown }
  | { ok: false; error: { name: string; code?: string | number; message: string } };

export interface UiEventMsg {
  type: "acf-event";
  event: unknown;
}
