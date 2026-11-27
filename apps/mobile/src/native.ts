import { App } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { Clipboard } from "@capacitor/clipboard";
import { Capacitor } from "@capacitor/core";

/**
 * Phone behaviour for the shared wallet screens, which were written for a browser extension.
 * Loaded before the screens (see main.ts).
 */
const native = Capacitor.isNativePlatform();

// ----------------------------------------------------------- clipboard
// The Android WebView refuses navigator.clipboard.readText() (Paste on the restore screen), so
// route both directions through the native clipboard.
if (native) {
  const clipboard = {
    writeText: (text: string) => Clipboard.write({ string: text }),
    readText: async () => (await Clipboard.read()).value ?? "",
  };
  Object.defineProperty(navigator, "clipboard", { value: clipboard, configurable: true });
}

// ----------------------------------------------------------- external links
// Block explorers, GoPlus, CertiK: open in the system browser (Custom Tab), never inside the
// wallet's own WebView.
function openExternal(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url, location.href);
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  void Browser.open({ url: u.href });
  return true;
}

if (native) {
  window.open = ((url?: string | URL) => {
    if (url) openExternal(String(url));
    return null;
  }) as typeof window.open;

  document.addEventListener(
    "click",
    (e) => {
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || a.origin === location.origin) return;
      e.preventDefault();
      openExternal(a.href);
    },
    true,
  );
}

// ----------------------------------------------------------- Android back button
// 1. close an open sheet or dialog, 2. go back one screen, 3. from a tab go to Home,
// 4. on Home, send the app to the background (keeps the wallet as it is).
if (native) {
  void App.addListener("backButton", () => {
    const overlays = document.querySelectorAll<HTMLElement>(".overlay");
    const top = overlays[overlays.length - 1];
    if (top) {
      // The screens close an overlay when it is clicked outside its sheet.
      top.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      if (top.isConnected) top.remove();
      return;
    }
    const back = document.querySelector<HTMLElement>('#app [title="Back"]');
    if (back) return back.click();
    const home = document.querySelector<HTMLElement>('[data-nav="home"]');
    if (home && !home.classList.contains("active")) return home.click();
    void App.minimizeApp();
  });
}
