/**
 * Mobile version of apps/extension/lib/view-mode.ts. The screens add `viewMode` to <body> as a
 * class, so `body.mobile` styles apply (src/mobile.css). There is no side panel or browser tab.
 */
export type ViewMode = "popup" | "panel" | "tab" | "mobile";

export const viewMode: ViewMode = "mobile";

export const SIDE_PANEL_DEFAULT_KEY = "ui:sidePanelDefault";

export function sidePanelApi(): null {
  return null;
}

export async function openSidePanel(): Promise<void> {
  throw new Error("Side panels are not available in the mobile app");
}

export async function openInTab(): Promise<void> {
  throw new Error("Browser tabs are not available in the mobile app");
}

export async function setToolbarMode(_mode: "toggle" | "popup"): Promise<void> {}

export async function applySidePanelDefault(_on: boolean): Promise<void> {}

export async function getSidePanelDefault(): Promise<boolean> {
  return false;
}

export async function setSidePanelDefault(_on: boolean): Promise<void> {}
