import { AcfWallet, DEFAULT_NETWORKS } from "@acf/core";
import { App } from "@capacitor/app";
import { DRAFT_KEY } from "../../../extension/lib/draft";
import { BiometricVault } from "./biometric-vault";
import { uiSession, walletPlatform } from "./storage";

/**
 * The wallet engine, running inside the app.
 *
 * In the extension, AcfWallet lives in the background service worker and the screens reach it by
 * messages. A mobile app has one process, so the screens call it directly (see api-client.ts).
 * This file does the rest of the background's job: auto-lock and checking pending transactions.
 */
const AUTO_LOCK_MS = 15 * 60_000;
const PENDING_REFRESH_MS = 60_000;

export const walletReady: Promise<AcfWallet> = AcfWallet.create(walletPlatform, {
  // Localhost (31337) only in `vite` dev mode. On the emulator, the host machine is 10.0.2.2, not 127.0.0.1.
  networks: import.meta.env.DEV ? DEFAULT_NETWORKS : DEFAULT_NETWORKS.filter((n) => n.chainId !== 31337),
  // No `passkey` option: WebAuthn passkeys are not available in the Android WebView.
});

// ----------------------------------------------------------- auto-lock
// Same rule as the extension: lock after 15 minutes without wallet activity. Timers don't run
// while the app is in the background, so the time away is also checked when the app comes back.

let autoLockTimer: ReturnType<typeof setTimeout> | undefined;
let lastActivity = Date.now();

/** Called on every wallet API call. */
export function touch() {
  lastActivity = Date.now();
  clearTimeout(autoLockTimer);
  autoLockTimer = setTimeout(() => void lockNow(), AUTO_LOCK_MS);
}

async function lockNow() {
  const wallet = await walletReady;
  if ((await wallet.getState()).unlocked) await wallet.lock();
}

void App.addListener("resume", () => {
  if (Date.now() - lastActivity >= AUTO_LOCK_MS) void lockNow();
});

// ----------------------------------------------------------- background work

let deviceUnlockWasOn = false;

void walletReady.then(async (wallet) => {
  deviceUnlockWasOn = (await wallet.getState()).deviceUnlock;
  wallet.on((e) => {
    if (e.type === "stateChanged" && !e.state.unlocked) {
      clearTimeout(autoLockTimer);
      // Locked: forget the screens' draft, as the extension's background does.
      void uiSession.remove(DRAFT_KEY);
    }
    // Wallet reset (or fingerprint unlock turned off): delete the phone's fingerprint key as well.
    // Only on the on -> off change, so a state update during setup can't delete the new key.
    if (e.type === "stateChanged") {
      if (deviceUnlockWasOn && !e.state.deviceUnlock) void BiometricVault.remove().catch(() => {});
      deviceUnlockWasOn = e.state.deviceUnlock;
    }
  });
  setInterval(() => void wallet.refreshPendingTransactions().catch(() => 0), PENDING_REFRESH_MS);
});
