import { getAddress } from "ethers";
import type { StorageAdapter } from "../platform";
import type { ConnectedSite } from "../types";

const KEY = "permissions:sites";

/** Which sites may see which accounts (eth_accounts). */
export class PermissionController {
  private sites = new Map<string, ConnectedSite>();

  constructor(private storage: StorageAdapter) {}

  async load(): Promise<void> {
    const saved = (await this.storage.get<ConnectedSite[]>(KEY)) ?? [];
    this.sites = new Map(saved.map((s) => [s.origin, s]));
  }

  accounts(origin: string): string[] {
    return this.sites.get(origin)?.accounts ?? [];
  }

  isPermitted(origin: string, address: string): boolean {
    return this.accounts(origin).some((a) => a.toLowerCase() === address.toLowerCase());
  }

  list(): ConnectedSite[] {
    return [...this.sites.values()];
  }

  async grant(origin: string, accounts: string[]): Promise<ConnectedSite> {
    const site: ConnectedSite = { origin, accounts: accounts.map((a) => getAddress(a)), connectedAt: Date.now() };
    this.sites.set(origin, site);
    await this.persist();
    return site;
  }

  async revoke(origin: string): Promise<void> {
    this.sites.delete(origin);
    await this.persist();
  }

  /** Removes an account from every site (e.g. when the wallet is reset). */
  async revokeAll(): Promise<void> {
    this.sites.clear();
    await this.persist();
  }

  private persist() {
    return this.storage.set(KEY, this.list());
  }
}
