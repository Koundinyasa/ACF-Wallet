import { MemoryStorage, type Platform, type StorageAdapter } from "@acf/core";
import { Preferences } from "@capacitor/preferences";

/**
 * Persistent storage on the device (Android SharedPreferences, private to the app).
 *
 * One Preferences group holds what chrome.storage.local holds in the extension: the encrypted
 * vault (AES-256-GCM, key wrapped with PBKDF2 of the password), wallet settings and the screens'
 * settings. They share one key space there too, and their keys don't overlap.
 * Values are JSON, like chrome.storage: no bigint, no class instances.
 *
 * `Preferences.configure` is global to the app, so it is called once, here, and nothing else
 * may call it.
 */
export const PREFS_GROUP = "piks";

/**
 * Version 0.1.0 called configure twice ("piks.wallet", then "piks.ui"), so its data ended up in
 * whichever ran last. Move it into PREFS_GROUP once:
 *   - an old key is removed only after it is copied, so an interrupted move just runs again;
 *   - a key PREFS_GROUP already has with a different value is left in both places, never
 *     overwritten or deleted (it can't happen in a normal upgrade; this keeps an old vault safe).
 */
const LEGACY_GROUPS = ["piks.wallet", "piks.ui"];

async function migrateLegacyGroups(): Promise<void> {
  for (const group of LEGACY_GROUPS) {
    await Preferences.configure({ group });
    const { keys } = await Preferences.keys();
    const old: [string, string][] = [];
    for (const key of keys) {
      const { value } = await Preferences.get({ key });
      if (value !== null) old.push([key, value]);
    }
    if (!old.length) continue;

    await Preferences.configure({ group: PREFS_GROUP });
    const moved: string[] = [];
    for (const [key, value] of old) {
      const current = (await Preferences.get({ key })).value;
      if (current === null) await Preferences.set({ key, value });
      if (current === null || current === value) moved.push(key);
    }

    await Preferences.configure({ group });
    for (const key of moved) await Preferences.remove({ key });
  }
  await Preferences.configure({ group: PREFS_GROUP });
}

/**
 * Resolves when storage can be used; every read and write waits for it. If the move fails, storage
 * fails too, rather than showing an empty wallet that invites creating a new one over the old.
 */
export const storageReady: Promise<void> = migrateLegacyGroups();
// The error is reported by the reads and writes that wait on it, not as an unhandled rejection.
storageReady.catch(() => {});

function preferencesStorage(): StorageAdapter {
  return {
    async get<T>(key: string) {
      await storageReady;
      const { value } = await Preferences.get({ key });
      return value === null ? undefined : (JSON.parse(value) as T);
    },
    async set(key, value) {
      await storageReady;
      await Preferences.set({ key, value: JSON.stringify(value) });
    },
    async remove(key) {
      await storageReady;
      await Preferences.remove({ key });
    },
  };
}

const deviceStorage = preferencesStorage();

/**
 * Wallet storage:
 *   persistent: device storage (survives restarts)
 *   session:    memory only, so the unlocked vault key is gone whenever the app process ends
 */
export const walletPlatform: Platform = {
  persistent: deviceStorage,
  session: new MemoryStorage(),
};

/** UI storage for the screens' own state. `uiSession` (the "reopen where you left off" draft) is memory only. */
export const uiSession = new MemoryStorage();
export const uiLocal = deviceStorage;
