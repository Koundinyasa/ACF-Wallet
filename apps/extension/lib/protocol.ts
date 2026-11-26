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
