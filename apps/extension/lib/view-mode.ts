import { browser } from "wxt/browser";

/**
 * Where the wallet UI is running:
 *  - popup: toolbar popup (closes when the page is clicked)
 *  - panel: Chrome side panel (stays open next to websites)
 *  - tab:   a normal browser tab ("Open in a browser tab")
 *  - mobile: the Android/iOS app (apps/mobile), which swaps in its own version of this module
 */
export type ViewMode = "popup" | "panel" | "tab" | "mobile";

export const viewMode: ViewMode = location.pathname.includes("sidepanel")
  ? "panel"
  : new URLSearchParams(location.search).get("view") === "tab"
    ? "tab"
    : "popup";

/** Saved choice: open the side panel (not the popup) when the toolbar icon is clicked. */
export const SIDE_PANEL_DEFAULT_KEY = "ui:sidePanelDefault";

type SidePanelApi = {
  open(opts: { windowId: number }): Promise<void>;
  close?(opts: { windowId: number }): Promise<void>;
  setPanelBehavior(opts: { openPanelOnActionClick: boolean }): Promise<void>;
  onOpened?: { addListener(fn: (info: { windowId: number; path?: string }) => void): void };
  onClosed?: { addListener(fn: (info: { windowId: number; path?: string }) => void): void };
};

/** chrome.sidePanel, or null where the browser does not support extension side panels. */
export function sidePanelApi(): SidePanelApi | null {
  const api = (globalThis as unknown as { chrome?: { sidePanel?: SidePanelApi } }).chrome?.sidePanel;
  return api && typeof api.open === "function" ? api : null;
}

/** Opens the wallet in the side panel of the current window (must run from a click). */
export async function openSidePanel(): Promise<void> {
  const api = sidePanelApi();
  if (!api) throw new Error("This browser does not support side panels for extensions");
  const win = await browser.windows.getCurrent();
  await api.open({ windowId: win.id! });
}

/** Opens the wallet as a normal tab (does not close when clicking elsewhere). */
export async function openInTab(): Promise<void> {
  await browser.tabs.create({ url: browser.runtime.getURL("/popup.html?view=tab") });
}

/**
 * What the toolbar icon does. "toggle": no popup; the background's action.onClicked handler
 * opens the side panel, or closes it if it is already open in that window (like MetaMask).
 * "popup": the normal toolbar popup.
 */
export async function setToolbarMode(mode: "toggle" | "popup"): Promise<void> {
  const api = sidePanelApi();
  if (!api) return;
  // We handle clicks ourselves (so a second click can close the panel); Chrome must not auto-open.
  await api.setPanelBehavior({ openPanelOnActionClick: false });
  await browser.action.setPopup({ popup: mode === "toggle" ? "" : "popup.html" });
}

/** "Always open in side panel" on/off: the icon toggles the panel, or opens the popup. */
export async function applySidePanelDefault(on: boolean): Promise<void> {
  await setToolbarMode(on ? "toggle" : "popup");
}

export async function getSidePanelDefault(): Promise<boolean> {
  const v = await browser.storage.local.get(SIDE_PANEL_DEFAULT_KEY);
  return v[SIDE_PANEL_DEFAULT_KEY] === true;
}

export async function setSidePanelDefault(on: boolean): Promise<void> {
  await browser.storage.local.set({ [SIDE_PANEL_DEFAULT_KEY]: on });
  await applySidePanelDefault(on);
}
