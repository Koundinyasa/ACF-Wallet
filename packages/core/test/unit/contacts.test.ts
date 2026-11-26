import { describe, expect, test } from "vitest";
import { AcfWallet, MAX_ADDRESSES_PER_CONTACT, memoryPlatform, type TxRecord } from "../../src";
import { FAST_KDF, PASSWORD, TEST_ACCOUNTS, TEST_MNEMONIC } from "../helpers/fixtures";

const ALICE = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const BTC_ADDR = "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu";

async function wallet() {
  const w = await AcfWallet.create(memoryPlatform(), { pbkdf2Iterations: FAST_KDF, defaultChainId: 137 });
  await w.importWallet(TEST_MNEMONIC, PASSWORD);
  return w;
}

describe("address book", () => {
  test("saves, normalizes, sorts, updates and deletes contacts", async () => {
    const w = await wallet();
    const c = await w.saveContact({
      name: "  Zed‮ ",
      addresses: [
        { network: "eip155:137", address: ALICE.toLowerCase(), label: "Main" },
        { network: "btc", address: BTC_ADDR.toUpperCase() },
      ],
    });
    expect(c.name).toBe("Zed");
    expect(c.addresses).toEqual([
      { network: "eip155:137", address: ALICE, label: "Main" },
      { network: "btc", address: BTC_ADDR, label: "" },
    ]);
    await w.saveContact({ name: "alice", addresses: [{ network: "eip155:1", address: TEST_ACCOUNTS[1]! }] });
    expect((await w.getContacts()).map((x) => x.name)).toEqual(["alice", "Zed"]);

    const renamed = await w.saveContact({ id: c.id, name: "Bob", addresses: c.addresses });
    expect(renamed.id).toBe(c.id);
    expect((await w.getContacts()).length).toBe(2);
    await w.deleteContact(c.id);
    expect((await w.getContacts()).map((x) => x.name)).toEqual(["alice"]);
    await expect(w.deleteContact(c.id)).rejects.toMatchObject({ code: "UNKNOWN_CONTACT" });
  });

  test("rejects bad input", async () => {
    const w = await wallet();
    const save = (input: Parameters<AcfWallet["saveContact"]>[0]) => w.saveContact(input);
    await expect(save({ name: " ", addresses: [{ network: "eip155:137", address: ALICE }] })).rejects.toMatchObject({ code: "INVALID_CONTACT" });
    await expect(save({ name: "A", addresses: [] })).rejects.toMatchObject({ code: "INVALID_CONTACT" });
    await expect(save({ name: "A", addresses: [{ network: "eip155:999999", address: ALICE }] })).rejects.toMatchObject({ code: "UNKNOWN_NETWORK" });
    await expect(save({ name: "A", addresses: [{ network: "tron", address: ALICE }] })).rejects.toMatchObject({ code: "UNKNOWN_NETWORK" });
    await expect(save({ name: "A", addresses: [{ network: "eip155:137", address: "0x1234" }] })).rejects.toMatchObject({ code: "INVALID_ADDRESS" });
    // Mixed case with a wrong checksum is a typo, not an address.
    await expect(save({ name: "A", addresses: [{ network: "eip155:137", address: ALICE.replace("F79", "f79") }] })).rejects.toMatchObject({ code: "INVALID_ADDRESS" });
    await expect(save({ name: "A", addresses: [{ network: "btc", address: ALICE }] })).rejects.toMatchObject({ code: "INVALID_ADDRESS" });
    await expect(save({ name: "A", addresses: [{ network: "btc-testnet4", address: BTC_ADDR }] })).rejects.toMatchObject({ code: "INVALID_ADDRESS" });
    const many = Array.from({ length: MAX_ADDRESSES_PER_CONTACT + 1 }, () => ({ network: "eip155:137", address: ALICE }));
    await expect(save({ name: "A", addresses: many })).rejects.toThrow(/up to/);
    await expect(save({ name: "A", addresses: [{ network: "eip155:137", address: ALICE }, { network: "eip155:137", address: ALICE.toLowerCase() }] })).rejects.toThrow(/twice/);
    await expect(save({ id: "nope", name: "A", addresses: [{ network: "eip155:137", address: ALICE }] })).rejects.toMatchObject({ code: "UNKNOWN_CONTACT" });
  });

  test("one address per network belongs to one contact; the same address on another network is fine", async () => {
    const w = await wallet();
    await w.saveContact({ name: "Alice", addresses: [{ network: "eip155:137", address: ALICE }] });
    await expect(w.saveContact({ name: "Mallory", addresses: [{ network: "eip155:137", address: ALICE.toLowerCase() }] })).rejects.toThrow(/already saved as "Alice"/);
    await w.saveContact({ name: "Alice on Ethereum", addresses: [{ network: "eip155:1", address: ALICE }] });
  });

  test("needs an unlocked wallet; reset deletes it", async () => {
    const w = await wallet();
    await w.saveContact({ name: "Alice", addresses: [{ network: "eip155:137", address: ALICE }] });
    await w.lock();
    await expect(w.getContacts()).rejects.toMatchObject({ code: "LOCKED" });
    await w.resetWallet();
    await w.importWallet(TEST_MNEMONIC, PASSWORD);
    expect(await w.getContacts()).toEqual([]);
  });
});

describe("recent recipients", () => {
  test("wallet sends from every account on that network, newest first, deduplicated; not dApp transactions", async () => {
    const w = await wallet();
    await w.addAccount();
    const rec = (from: string, to: string, timestamp: number, extra: Partial<TxRecord> = {}): TxRecord => ({
      hash: `0x${timestamp.toString(16).padStart(64, "0")}`, chainId: 137, from, to, direction: "out", token: null,
      symbol: "POL", decimals: 18, value: "1", status: "confirmed", timestamp, ...extra,
    });
    await w.activity.upsert(rec(TEST_ACCOUNTS[0]!, ALICE.toLowerCase(), 1000));
    await w.activity.upsert(rec(TEST_ACCOUNTS[1]!, ALICE, 3000));
    await w.activity.upsert(rec(TEST_ACCOUNTS[0]!, TEST_ACCOUNTS[2]!, 2000));
    await w.activity.upsert(rec(TEST_ACCOUNTS[0]!, "0x5FbDB2315678afecb367f032d93F642f64180aa3", 4000, { origin: "https://dapp.example" }));
    await w.activity.upsert(rec(TEST_ACCOUNTS[0]!, TEST_ACCOUNTS[3]!, 5000, { status: "failed" }));
    await w.activity.upsert({ ...rec(TEST_ACCOUNTS[0]!, TEST_ACCOUNTS[0]!, 6000), chainId: 1 });

    expect(await w.getRecentRecipients("eip155:137")).toEqual([
      { address: ALICE, timestamp: 3000 },
      { address: TEST_ACCOUNTS[2], timestamp: 2000 },
    ]);
    expect(await w.getRecentRecipients("eip155:56")).toEqual([]);
  });
});
