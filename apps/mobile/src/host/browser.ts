import type { StorageAdapter } from "@acf/core";
import { uiLocal, uiSession } from "./storage";

/**
 * Mobile stand-in for `wxt/browser`. The shared screens only use `browser.storage` (for the
 * "reopen where you left off" draft); tabs, windows, the side panel and the toolbar don't exist
 * on a phone.
 */
type Items = Record<string, unknown>;

function area(store: StorageAdapter) {
  return {
    async get(keys: string | string[]): Promise<Items> {
      const out: Items = {};
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        const v = await store.get(k);
        if (v !== undefined) out[k] = v;
      }
      return out;
    },
    async set(items: Items): Promise<void> {
      for (const [k, v] of Object.entries(items)) await store.set(k, v);
    },
    async remove(keys: string | string[]): Promise<void> {
      for (const k of Array.isArray(keys) ? keys : [keys]) await store.remove(k);
    },
  };
}

export const browser = {
  storage: {
    local: area(uiLocal),
    session: area(uiSession),
  },
};
