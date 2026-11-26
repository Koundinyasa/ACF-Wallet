/**
 * Platform adapters. @acf/core never touches chrome.*, window or React Native directly:
 * each app passes its own implementation.
 *
 *   extension: persistent = chrome.storage.local, session = chrome.storage.session
 *   mobile:    persistent = MMKV + Keychain/Keystore, session = in-memory
 *   cli/tests: MemoryStorage or a JSON file
 */
export interface StorageAdapter {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface Platform {
  /** Survives restarts. Holds the encrypted vault and non-secret settings. */
  persistent: StorageAdapter;
  /** Cleared when the browser/app closes. Holds the unlocked vault key so a restarted service worker stays unlocked. */
  session: StorageAdapter;
}

export class MemoryStorage implements StorageAdapter {
  private data = new Map<string, string>();

  async get<T>(key: string): Promise<T | undefined> {
    const v = this.data.get(key);
    return v === undefined ? undefined : (JSON.parse(v) as T);
  }

  async set(key: string, value: unknown): Promise<void> {
    // JSON round-trip mimics chrome.storage: no bigint, no class instances.
    this.data.set(key, JSON.stringify(value));
  }

  async remove(key: string): Promise<void> {
    this.data.delete(key);
  }

  clear() {
    this.data.clear();
  }
}

export function memoryPlatform(): Platform {
  return { persistent: new MemoryStorage(), session: new MemoryStorage() };
}
