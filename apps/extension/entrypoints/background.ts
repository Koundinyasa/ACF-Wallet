import { AcfWallet, DEFAULT_NETWORKS, ProviderRpcError, isWalletApiMethod, type WalletEvent } from "@acf/core";
import { browser, type Browser } from "wxt/browser";
import { defineBackground } from "wxt/utils/define-background";
import { chromePlatform } from "../lib/chrome-storage";
import { DRAFT_KEY, DRAFT_TTL_MS, isPendingConfirmation, type DraftSummary } from "../lib/draft";
import { getSidePanelDefault, setToolbarMode, sidePanelApi } from "../lib/view-mode";
import {
  PROVIDER_PORT,
  type ApiRequestMsg,
  type ApiResponseMsg,
  type BackgroundToPage,
  type ProviderRequestMsg,
} from "../lib/protocol";

const AUTO_LOCK_MINUTES = 15;
/** Size of the dApp approval window (same as the toolbar popup's 360×600 content plus window chrome). */
const APPROVAL_WIDTH = 380;
const APPROVAL_HEIGHT = 640;
const ALARM_PENDING = "acf-pending-tx";
const ALARM_AUTOLOCK = "acf-autolock";
const ALARM_BADGE = "acf-badge-refresh";

export default defineBackground({
  type: "module",
  main() {
    // MV3: every listener must be registered synchronously on startup,
    // so we register them first and await the wallet inside each handler.
    // Localhost (31337) is for development only: available in `pnpm dev` and debug builds.
    const devBuild = import.meta.env.DEV || import.meta.env.VITE_ACF_DEBUG === "1";
    // ----------------------------------------------------------- side panel <-> toolbar icon
    // Like MetaMask: while the side panel is open, the toolbar icon closes it (instead of opening
    // the popup). Windows with an open panel are kept in session storage so this survives the
    // service worker sleeping.
    const PANEL_WINDOWS = "ui:panelWindows";
    /** In-memory copy, so a toolbar click can decide synchronously (open() needs the user gesture). */
    let openPanels: Set<number> | null = null;
    const loadPanels = browser.storage.session
      .get(PANEL_WINDOWS)
      .then((v) => (openPanels = new Set((v[PANEL_WINDOWS] as number[] | undefined) ?? [])))
      .catch(() => (openPanels = new Set()));
    const savePanels = async () => {
      await loadPanels;
      await browser.storage.session.set({ [PANEL_WINDOWS]: [...openPanels!] });
    };
    const refreshToolbar = async () => {
      await loadPanels;
      await setToolbarMode(openPanels!.size > 0 || (await getSidePanelDefault()) ? "toggle" : "popup");
    };
    const panel = sidePanelApi();
    if (panel) {
      panel.onOpened?.addListener(async ({ windowId }) => {
        await loadPanels;
        openPanels!.add(windowId);
        await savePanels();
        await refreshToolbar();
      });
      panel.onClosed?.addListener(async ({ windowId }) => {
        await loadPanels;
        openPanels!.delete(windowId);
        await savePanels();
        await refreshToolbar();
      });
      // Only fires when there is no popup, i.e. in "toggle" mode.
      browser.action.onClicked.addListener((tab) => {
        const windowId = tab.windowId;
        if (openPanels) {
          if (openPanels.has(windowId) && panel.close) void panel.close({ windowId }).catch(() => {});
          else void panel.open({ windowId }).catch(() => {});
          return;
        }
        // Worker just woke up and has not read its state yet: open now (keeps the gesture);
        // if the panel turns out to have been open already, this click meant "close".
        void panel.open({ windowId }).catch(() => {});
        void loadPanels.then(() => {
          if (openPanels!.has(windowId) && panel.close) void panel.close({ windowId }).catch(() => {});
        });
      });
      browser.windows.onRemoved.addListener(async (id) => {
        await loadPanels;
        if (openPanels!.delete(id)) {
          await savePanels();
          await refreshToolbar();
        }
      });
      // Fresh browser session: no panel can be open yet.
      browser.runtime.onStartup.addListener(async () => {
        await loadPanels;
        openPanels!.clear();
        await savePanels();
        await refreshToolbar();
      });
      void refreshToolbar().catch(() => {});
    }

    const walletReady = AcfWallet.create(chromePlatform(), {
      networks: devBuild ? DEFAULT_NETWORKS : DEFAULT_NETWORKS.filter((n) => n.chainId !== 31337),
      // Touch ID / passkey unlock is bound to this extension. Chrome uses the full extension
      // origin ("chrome-extension://<id>") as the WebAuthn RP id for extension pages.
      passkey: { rpId: browser.runtime.getURL("/").replace(/\/$/, ""), origin: browser.runtime.getURL("/").replace(/\/$/, "") },
    });
    const ports = new Map<Browser.runtime.Port, string>();
    let approvalWindowId: number | null = null;

    // ----------------------------------------------------------- toolbar badge
    // Like MetaMask: a number on the icon while something waits for the user's confirmation:
    // dApp approvals + a send left on its Review screen (the popup's draft).
    void browser.action.setBadgeBackgroundColor({ color: "#4f5bd5" }).catch(() => {});
    const badgeTextColor = (browser.action as unknown as { setBadgeTextColor?: (d: { color: string }) => Promise<void> }).setBadgeTextColor;
    void badgeTextColor?.({ color: "#ffffff" }).catch(() => {});
    async function updateBadge() {
      const wallet = await walletReady;
      const approvals = wallet.approvals.list().length;
      const draft = (await browser.storage.session.get(DRAFT_KEY))[DRAFT_KEY] as DraftSummary | undefined;
      const pendingSend = isPendingConfirmation(draft);
      const n = approvals + (pendingSend ? 1 : 0);
      await browser.action.setBadgeText({ text: n > 0 ? String(n) : "" });
      // Drop the "1" when the draft expires, even if nothing else happens.
      if (pendingSend) browser.alarms.create(ALARM_BADGE, { when: draft!.savedAt + DRAFT_TTL_MS + 1_000 });
    }
    browser.storage.onChanged.addListener((changes, area) => {
      if (area === "session" && DRAFT_KEY in changes) void updateBadge();
    });

    walletReady.then((wallet) => {
      wallet.on((e) => onWalletEvent(wallet, e));
      void updateBadge();
      if (import.meta.env.VITE_ACF_DEBUG === "1") {
        // Debug builds only: inspect the service worker and call `await acf.getState()`.
        (globalThis as unknown as { acf: AcfWallet }).acf = wallet;
        console.info("[acf] debug build: wallet exposed as globalThis.acf");
      }
    });

    // ----------------------------------------------------------- dApp provider (content script ports)

    browser.runtime.onConnect.addListener((port) => {
      if (port.name !== PROVIDER_PORT) return;
      const origin = originOf(port.sender);
      if (!origin) return port.disconnect();
      ports.set(port, origin);
      port.onDisconnect.addListener(() => ports.delete(port));

      port.onMessage.addListener(async (msg: ProviderRequestMsg) => {
        if (msg?.type !== "request" || typeof msg.id !== "number") return;
        const wallet = await walletReady;
        let reply: BackgroundToPage;
        try {
          const result = await wallet.request(origin, msg.payload);
          reply = { type: "response", id: msg.id, result };
        } catch (err) {
          const e = err instanceof ProviderRpcError ? err : new ProviderRpcError(-32603, String((err as Error)?.message ?? err));
          reply = { type: "response", id: msg.id, error: { code: e.code, message: e.message, data: e.data } };
        }
        safePost(port, reply);
      });
    });

    // ----------------------------------------------------------- UI API (popup, approval window)

    browser.runtime.onMessage.addListener((raw, sender, sendResponse) => {
      const msg = raw as ApiRequestMsg;
      if (msg?.type !== "acf-api") return false;
      // Only our own extension pages may call the wallet API — never content scripts or other extensions.
      if (sender.id !== browser.runtime.id || !sender.url?.startsWith(browser.runtime.getURL("/"))) {
        sendResponse({ ok: false, error: { name: "Forbidden", message: "Not allowed" } } satisfies ApiResponseMsg);
        return false;
      }
      handleApi(msg).then(sendResponse);
      return true; // async response
    });

    async function handleApi(msg: ApiRequestMsg): Promise<ApiResponseMsg> {
      if (!isWalletApiMethod(msg.method)) {
        return { ok: false, error: { name: "UnknownMethod", message: `Unknown method ${msg.method}` } };
      }
      try {
        const wallet = await walletReady;
        const fn = wallet[msg.method] as (...a: unknown[]) => Promise<unknown>;
        const result = await fn.apply(wallet, Array.isArray(msg.args) ? msg.args : []);
        resetAutoLock();
        return { ok: true, result: result ?? null };
      } catch (err) {
        const e = err as { name?: string; code?: string | number; message?: string };
        return { ok: false, error: { name: e?.name ?? "Error", code: e?.code, message: e?.message ?? String(err) } };
      }
    }

    // ----------------------------------------------------------- events out

    function onWalletEvent(wallet: AcfWallet, e: WalletEvent) {
      // To extension pages (popup / approval window), ignore "no receiver" errors.
      browser.runtime.sendMessage({ type: "acf-event", event: e }).catch(() => {});

      if (e.type === "approvalRequested") void openApprovalWindow();
      if (e.type === "accountsChanged") {
        for (const [port, origin] of ports) {
          if (origin === e.origin) safePost(port, { type: "event", event: "accountsChanged", data: e.accounts });
        }
      }
      if (e.type === "chainChanged") {
        for (const port of ports.keys()) safePost(port, { type: "event", event: "chainChanged", data: e.chainId });
      }
      if (e.type === "stateChanged" && !e.state.unlocked) {
        browser.alarms.clear(ALARM_AUTOLOCK);
        // Locked: forget the popup's draft (and with it the badge).
        void browser.storage.session.remove(DRAFT_KEY).catch(() => {});
      }
      if (e.type === "approvalRequested" || e.type === "approvalsChanged") void updateBadge();
      void wallet;
    }

    /** Only one approval window, even when many requests arrive at once (no window flood). */
    let openingApprovalWindow: Promise<void> | null = null;
    function openApprovalWindow(): Promise<void> {
      openingApprovalWindow ??= openApprovalWindowOnce().finally(() => (openingApprovalWindow = null));
      return openingApprovalWindow;
    }

    async function openApprovalWindowOnce() {
      if (approvalWindowId !== null) {
        try {
          await browser.windows.update(approvalWindowId, { focused: true });
          return;
        } catch {
          approvalWindowId = null;
        }
      }
      // Always the top-right corner of the browser window the user is in (MetaMask's placement), on every
      // OS. Without a position each OS picks its own spot, and a full-screen browser or a window manager
      // (macOS tiling, Stage Manager, Windows Snap, Rectangle) can open it full screen.
      const anchor = await browser.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => undefined);
      const pos =
        anchor && anchor.state !== "minimized" && anchor.left !== undefined && anchor.top !== undefined && anchor.width !== undefined
          ? { left: Math.max(anchor.left, anchor.left + anchor.width - APPROVAL_WIDTH - 16), top: anchor.top + 72 }
          : null;
      const base = { url: browser.runtime.getURL("/approval.html"), type: "popup" as const, width: APPROVAL_WIDTH, height: APPROVAL_HEIGHT, focused: true };
      // Chrome refuses a position that is mostly off-screen (unusual multi-monitor layouts): the window
      // must still open, so then the OS places it and the correction below tries the corner again.
      const win = await browser.windows.create({ ...base, ...pos }).catch(() => browser.windows.create(base));
      approvalWindowId = win?.id ?? null;
      if (win?.id === undefined) return;
      // Whatever the OS or a window manager did (full screen, maximised, resized, moved): put it back to a
      // normal 380×640 window in the corner.
      const wrongSize = win.state !== "normal" || win.width !== APPROVAL_WIDTH || win.height !== APPROVAL_HEIGHT;
      const wrongPlace = pos !== null && (win.left !== pos.left || win.top !== pos.top);
      if (wrongSize || wrongPlace) {
        const fix = { state: "normal" as const, width: APPROVAL_WIDTH, height: APPROVAL_HEIGHT, focused: true };
        await browser.windows
          .update(win.id, { ...fix, ...pos })
          .catch(() => browser.windows.update(win.id!, fix))
          .catch(() => {});
      }
    }

    browser.windows.onRemoved.addListener(async (id) => {
      if (id !== approvalWindowId) return;
      approvalWindowId = null;
      // Closing the window = rejecting what is still pending.
      (await walletReady).approvals.rejectAll();
    });

    // ----------------------------------------------------------- alarms

    browser.alarms.create(ALARM_PENDING, { periodInMinutes: 1 });
    browser.alarms.onAlarm.addListener(async (alarm) => {
      const wallet = await walletReady;
      if (alarm.name === ALARM_PENDING) await wallet.refreshPendingTransactions().catch(() => 0);
      if (alarm.name === ALARM_AUTOLOCK) await wallet.lock();
      if (alarm.name === ALARM_BADGE) await updateBadge();
    });

    function resetAutoLock() {
      browser.alarms.create(ALARM_AUTOLOCK, { delayInMinutes: AUTO_LOCK_MINUTES });
    }
  },
});

function originOf(sender?: Browser.runtime.MessageSender): string | null {
  if (!sender) return null;
  if (sender.origin && sender.origin !== "null") return sender.origin;
  try {
    return sender.url ? new URL(sender.url).origin : null;
  } catch {
    return null;
  }
}

function safePost(port: Browser.runtime.Port, msg: BackgroundToPage) {
  try {
    port.postMessage(msg);
  } catch {
    // port closed (tab navigated away)
  }
}
