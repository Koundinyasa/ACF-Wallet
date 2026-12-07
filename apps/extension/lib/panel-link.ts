import { browser, type Browser } from "wxt/browser";
import { KEEPALIVE_PING_MS, PANEL_PORT, type BackgroundToPanel, type PanelShowing, type PanelToBackground } from "./protocol";

/** Side panel paths: the wallet, and the approval screen shown inside the panel. */
export const PANEL_WALLET_URL = "/sidepanel.html";
export const PANEL_APPROVAL_URL = "/approval.html?panel=1";

/**
 * Keeps the background informed that a side panel is open in this window, and what it shows.
 * `onShowApprovals`: the background wants a dApp request shown here. `onLost`: the background
 * restarted (anything it held in memory, like a waiting request, is gone); the link reconnects.
 */
export function linkPanel(showing: PanelShowing, handlers: { onShowApprovals?: () => void; onLost?: () => void } = {}): void {
  void browser.windows
    .getCurrent()
    .then((win) => {
      if (win.id !== undefined) connect(win.id);
    })
    .catch(() => {});

  function connect(windowId: number) {
    let port: Browser.runtime.Port;
    try {
      port = browser.runtime.connect({ name: PANEL_PORT });
    } catch {
      return; // extension reloaded: this page is stale
    }
    const send = (msg: PanelToBackground) => {
      try {
        port.postMessage(msg);
      } catch {
        /* disconnected: handled below */
      }
    };
    send({ type: "hello", windowId, showing });
    const timer = window.setInterval(() => send({ type: "ping" }), KEEPALIVE_PING_MS);
    port.onMessage.addListener((msg: BackgroundToPanel) => {
      if (msg?.type === "show-approvals") handlers.onShowApprovals?.();
    });
    port.onDisconnect.addListener(() => {
      window.clearInterval(timer);
      handlers.onLost?.();
      window.setTimeout(() => connect(windowId), 500);
    });
  }
}
