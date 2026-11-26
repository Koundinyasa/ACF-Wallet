import { hexlify } from "ethers";
import { randomBytes } from "../crypto/vault";
import { WalletError } from "../errors";
import type { StorageAdapter } from "../platform";
import { sanitizeLabel } from "../sanitize";
import type { AddressNetwork, Contact, ContactAddress, ContactInput } from "../types";

const KEY = "addressBook";
export const MAX_CONTACTS = 200;
export const MAX_ADDRESSES_PER_CONTACT = 10;
const NAME_MAX = 32;
const LABEL_MAX = 32;

/** Validates one address for its network and returns the normalized form. Throws WalletError. */
export type AddressNormalizer = (network: string, address: string) => { network: AddressNetwork; address: string };

/** Same address? EVM and bech32 addresses are case-insensitive; base58 Bitcoin addresses are not. */
const sameAddress = (a: string, b: string) =>
  /^(0x|bc1|tb1)/i.test(a) ? a.toLowerCase() === b.toLowerCase() : a === b;

/**
 * Saved addresses with nicknames (Settings → Address book, and the picker on Send).
 * Not secret, so it lives next to the vault in persistent storage, not inside it.
 * Everything is validated here, so a bad record can never reach the send form.
 */
export class AddressBook {
  constructor(private storage: StorageAdapter) {}

  async list(): Promise<Contact[]> {
    const raw = await this.storage.get<Contact[]>(KEY);
    const items = Array.isArray(raw) ? raw : [];
    return items.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  }

  async save(input: ContactInput, normalize: AddressNormalizer): Promise<Contact> {
    const name = sanitizeLabel(input?.name, NAME_MAX);
    if (!name) throw new WalletError("INVALID_CONTACT", "Enter a name");
    const rows = Array.isArray(input?.addresses) ? input.addresses : [];
    if (!rows.length) throw new WalletError("INVALID_CONTACT", "Add at least one address");
    if (rows.length > MAX_ADDRESSES_PER_CONTACT) {
      throw new WalletError("INVALID_CONTACT", `A contact can have up to ${MAX_ADDRESSES_PER_CONTACT} addresses`);
    }

    const addresses: ContactAddress[] = [];
    for (const row of rows) {
      const { network, address } = normalize(String(row?.network ?? ""), String(row?.address ?? "").trim());
      if (addresses.some((x) => x.network === network && sameAddress(x.address, address))) {
        throw new WalletError("INVALID_CONTACT", "The same address is added twice");
      }
      addresses.push({ network, address, label: sanitizeLabel(row?.label, LABEL_MAX) });
    }

    const all = await this.list();
    const existing = input.id ? all.find((c) => c.id === input.id) : undefined;
    if (input.id && !existing) throw new WalletError("UNKNOWN_CONTACT", "This contact no longer exists");
    for (const other of all) {
      if (other.id === input.id) continue;
      const clash = other.addresses.find((x) => addresses.some((y) => y.network === x.network && sameAddress(x.address, y.address)));
      if (clash) throw new WalletError("INVALID_CONTACT", `This address is already saved as "${other.name}"`);
    }
    if (!existing && all.length >= MAX_CONTACTS) {
      throw new WalletError("INVALID_CONTACT", `The address book holds up to ${MAX_CONTACTS} contacts`);
    }

    const contact: Contact = { id: existing?.id ?? hexlify(randomBytes(12)).slice(2), name, addresses, updatedAt: Date.now() };
    await this.storage.set(KEY, [...all.filter((c) => c.id !== contact.id), contact]);
    return contact;
  }

  async remove(id: string): Promise<void> {
    const all = await this.list();
    if (!all.some((c) => c.id === id)) throw new WalletError("UNKNOWN_CONTACT", "This contact no longer exists");
    await this.storage.set(KEY, all.filter((c) => c.id !== id));
  }

  clear(): Promise<void> {
    return this.storage.remove(KEY);
  }
}
