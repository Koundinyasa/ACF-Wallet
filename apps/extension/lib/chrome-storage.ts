import type { Platform, StorageAdapter } from "@acf/core";
import { browser } from "wxt/browser";

/** chrome.storage area as a @acf/core StorageAdapter. */
function area(name: "local" | "session"): StorageAdapter {
  const store = browser.storage[name];
  return {
    async get<T>(key: string) {
      const out = await store.get(key);
      return out[key] as T | undefined;
    },
    set: (key, value) => store.set({ [key]: value }),
    remove: (key) => store.remove(key),
  };
}

/**
 * persistent: chrome.storage.local   (encrypted vault, settings, activity)
 * session:    chrome.storage.session (unlocked vault key; in memory, cleared when the browser closes,
 *                                     not readable by content scripts by default)
 */
export function chromePlatform(): Platform {
  return { persistent: area("local"), session: area("session") };
}
