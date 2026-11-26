import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { StorageAdapter } from "@acf/core";

/**
 * Persistent storage in a JSON file (the encrypted vault, settings, activity).
 * The unlocked vault key is never written here: the CLI asks for the password on each run.
 */
export class FileStorage implements StorageAdapter {
  constructor(private path: string) {}

  private read(): Record<string, unknown> {
    return existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : {};
  }

  async get<T>(key: string): Promise<T | undefined> {
    return this.read()[key] as T | undefined;
  }

  async set(key: string, value: unknown): Promise<void> {
    const data = this.read();
    data[key] = value;
    writeFileSync(this.path, JSON.stringify(data, null, 2), { mode: 0o600 });
  }

  async remove(key: string): Promise<void> {
    const data = this.read();
    delete data[key];
    writeFileSync(this.path, JSON.stringify(data, null, 2), { mode: 0o600 });
  }
}
