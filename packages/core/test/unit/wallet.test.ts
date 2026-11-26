import { describe, expect, test } from "vitest";
import { AcfWallet, MemoryStorage, NEW_PHRASE_WORDS, type Platform } from "../../src";
import { FAST_KDF, OTHER_ADDRESS, OTHER_PRIVATE_KEY, PASSWORD, TEST_ACCOUNTS, TEST_MNEMONIC, TEST_PRIVATE_KEYS } from "../helpers/fixtures";

const newPlatform = (): Platform => ({ persistent: new MemoryStorage(), session: new MemoryStorage() });
const make = (platform = newPlatform()) => AcfWallet.create(platform, { pbkdf2Iterations: FAST_KDF });

describe("onboarding", () => {
  test("create -> 18 words, unlocked, not backed up yet", async () => {
    const w = await make();
    const { phrase, confirmIndexes } = await w.createWallet(PASSWORD);
    expect(phrase).toHaveLength(NEW_PHRASE_WORDS);
    expect(confirmIndexes).toHaveLength(4);
    expect(await w.getState()).toMatchObject({ initialized: true, unlocked: true, backedUp: false });
    expect(await w.getAccounts()).toHaveLength(1);
  });

  test("backup confirmation needs the right words at the asked positions", async () => {
    const w = await make();
    const { phrase, confirmIndexes } = await w.createWallet(PASSWORD);
    const wrong = confirmIndexes.map((index) => ({ index, word: phrase[(index + 1) % phrase.length]! }));
    await expect(w.confirmBackup(wrong)).rejects.toMatchObject({ code: "BACKUP_MISMATCH" });
    await w.confirmBackup(confirmIndexes.map((index) => ({ index, word: phrase[index]! })));
    expect((await w.getState()).backedUp).toBe(true);
  });

  test("rejects weak passwords and a second wallet", async () => {
    const w = await make();
    await expect(w.createWallet("short")).rejects.toMatchObject({ code: "WEAK_PASSWORD" });
    await w.createWallet(PASSWORD);
    await expect(w.createWallet(PASSWORD)).rejects.toMatchObject({ code: "ALREADY_INITIALIZED" });
  });

  test("import restores the same address as other wallets", async () => {
    const w = await make();
    await w.importWallet(TEST_MNEMONIC, PASSWORD);
    expect((await w.getAccounts())[0]!.address).toBe(TEST_ACCOUNTS[0]);
    expect((await w.getState()).backedUp).toBe(true);
    await expect((await make()).importWallet("not a phrase", PASSWORD)).rejects.toMatchObject({ code: "INVALID_PHRASE" });
  });
});

describe("lock and session", () => {
  test("lock, wrong password, unlock", async () => {
    const w = await make();
    await w.importWallet(TEST_MNEMONIC, PASSWORD);
    await w.lock();
    expect((await w.getState()).unlocked).toBe(false);
    await expect(w.getAccounts()).rejects.toMatchObject({ code: "LOCKED" });
    await expect(w.unlock("bad-password")).rejects.toMatchObject({ code: "WRONG_PASSWORD" });
    await w.unlock(PASSWORD);
    expect((await w.getAccounts())[0]!.address).toBe(TEST_ACCOUNTS[0]);
  });

  test("a restarted service worker stays unlocked via session storage", async () => {
    const platform = newPlatform();
    const w1 = await make(platform);
    await w1.importWallet(TEST_MNEMONIC, PASSWORD);
    await w1.addAccount();
    const w2 = await make(platform); // simulates MV3 worker restart
    expect((await w2.getState()).unlocked).toBe(true);
    expect((await w2.getAccounts()).map((a) => a.address)).toEqual(TEST_ACCOUNTS.slice(0, 2));
  });

  test("a closed browser (session cleared) starts locked", async () => {
    const platform = newPlatform();
    const w1 = await make(platform);
    await w1.importWallet(TEST_MNEMONIC, PASSWORD);
    (platform.session as MemoryStorage).clear();
    const w2 = await make(platform);
    expect(await w2.getState()).toMatchObject({ initialized: true, unlocked: false });
  });

  test("never stores the phrase or keys in plain text", async () => {
    const platform = newPlatform();
    const w = await make(platform);
    await w.importWallet(TEST_MNEMONIC, PASSWORD);
    await w.importPrivateKey(TEST_PRIVATE_KEYS[1]!);
    const dump = JSON.stringify(await platform.persistent.get("vault"));
    expect(dump).not.toContain("junk");
    expect(dump).not.toContain(TEST_PRIVATE_KEYS[1]!.slice(2));
  });

  test("change password, reveal phrase, reset", async () => {
    const w = await make();
    await w.importWallet(TEST_MNEMONIC, PASSWORD);
    await w.changePassword(PASSWORD, "another-password");
    await expect(w.revealPhrase(PASSWORD)).rejects.toMatchObject({ code: "WRONG_PASSWORD" });
    expect((await w.revealPhrase("another-password")).join(" ")).toBe(TEST_MNEMONIC);
    await w.resetWallet();
    expect(await w.getState()).toMatchObject({ initialized: false, unlocked: false });
  });
});

describe("accounts", () => {
  test("add, import, select", async () => {
    const w = await make();
    await w.importWallet(TEST_MNEMONIC, PASSWORD);
    const second = await w.addAccount();
    const imported = await w.importPrivateKey(OTHER_PRIVATE_KEY);
    expect(second.address).toBe(TEST_ACCOUNTS[1]);
    expect(imported).toMatchObject({ type: "imported", address: OTHER_ADDRESS });
    // importing a key the phrase already covers does not create a duplicate
    expect((await w.importPrivateKey(TEST_PRIVATE_KEYS[1]!)).type).toBe("hd");
    expect(await w.getAccounts()).toHaveLength(3);
    await w.selectAccount(second.address);
    expect((await w.getState()).selectedAddress).toBe(TEST_ACCOUNTS[1]);
    await expect(w.selectAccount(TEST_ACCOUNTS[2]!)).rejects.toMatchObject({ code: "UNKNOWN_ACCOUNT" });
  });
});

describe("multiple wallets, names, removal", () => {
  /** BIP-39 test vector; its first account is well known. */
  const SECOND_MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
  const SECOND_ADDRESS = "0x9858EfFD232B4033E47d90003D41EC34EcaEda94";

  test("adds a second recovery phrase as its own wallet, survives lock/unlock", async () => {
    const w = await make();
    await w.importWallet(TEST_MNEMONIC, PASSWORD);
    const added = await w.addWallet(SECOND_MNEMONIC);
    expect(added).toMatchObject({ address: SECOND_ADDRESS, type: "hd", wallet: 1, index: 0 });
    expect((await w.getState()).selectedAddress).toBe(SECOND_ADDRESS);

    const more = await w.addAccount(1);
    expect(more).toMatchObject({ wallet: 1, index: 1 });
    await expect(w.addWallet(SECOND_MNEMONIC)).rejects.toMatchObject({ code: "DUPLICATE_WALLET" });
    await expect(w.addWallet(TEST_MNEMONIC)).rejects.toMatchObject({ code: "DUPLICATE_WALLET" });

    await w.lock();
    await w.unlock(PASSWORD);
    const accounts = await w.getAccounts();
    expect(accounts.map((a) => a.address)).toEqual([TEST_ACCOUNTS[0], SECOND_ADDRESS, more.address]);
    expect(await w.revealPhrase(PASSWORD, 1)).toEqual(SECOND_MNEMONIC.split(" "));
    expect((await w.revealPhrase(PASSWORD)).join(" ")).toBe(TEST_MNEMONIC);
  });

  test("rename persists outside the vault; empty name restores the default", async () => {
    const platform = newPlatform();
    const w = await make(platform);
    await w.importWallet(TEST_MNEMONIC, PASSWORD);
    await w.renameAccount(TEST_ACCOUNTS[0]!, "  Main   savings ");
    expect((await w.getAccounts())[0]!.name).toBe("Main savings");
    const again = await make(platform);
    expect((await again.getAccounts())[0]!.name).toBe("Main savings");
    await again.renameAccount(TEST_ACCOUNTS[0]!, "");
    expect((await again.getAccounts())[0]!.name).toBe("Account 1");
    await expect(w.renameAccount(OTHER_ADDRESS, "x")).rejects.toMatchObject({ code: "UNKNOWN_ACCOUNT" });
  });

  test("only imported accounts can be removed; selection falls back", async () => {
    const w = await make();
    await w.importWallet(TEST_MNEMONIC, PASSWORD);
    const imported = await w.importPrivateKey(OTHER_PRIVATE_KEY);
    await w.selectAccount(imported.address);
    await expect(w.removeAccount(TEST_ACCOUNTS[0]!)).rejects.toMatchObject({ code: "UNKNOWN_ACCOUNT" });
    await w.removeAccount(imported.address);
    expect((await w.getAccounts()).map((a) => a.address)).toEqual([TEST_ACCOUNTS[0]]);
    expect((await w.getState()).selectedAddress).toBe(TEST_ACCOUNTS[0]);
    await w.lock();
    await w.unlock(PASSWORD);
    expect(await w.getAccounts()).toHaveLength(1);
  });
});

describe("forgot password: restore from phrase", () => {
  test("replaces the locked wallet with the phrase and a new password", async () => {
    const w = await make();
    await w.createWallet(PASSWORD);
    await w.lock();
    await w.restoreWallet(TEST_MNEMONIC, "brand-new-password");
    expect(await w.getState()).toMatchObject({ initialized: true, unlocked: true, backedUp: true });
    expect((await w.getAccounts()).map((a) => a.address)).toEqual([TEST_ACCOUNTS[0]]);
    await w.lock();
    await expect(w.unlock(PASSWORD)).rejects.toMatchObject({ code: "WRONG_PASSWORD" });
    await w.unlock("brand-new-password");
  });

  test("a bad phrase or weak password leaves the current wallet untouched", async () => {
    const w = await make();
    await w.importWallet(TEST_MNEMONIC, PASSWORD);
    await w.lock();
    await expect(w.restoreWallet("not a real phrase at all", "brand-new-password")).rejects.toMatchObject({ code: "INVALID_PHRASE" });
    await expect(w.restoreWallet(TEST_MNEMONIC, "short")).rejects.toMatchObject({ code: "WEAK_PASSWORD" });
    await w.unlock(PASSWORD);
    expect((await w.getAccounts())[0]!.address).toBe(TEST_ACCOUNTS[0]);
  });
});

describe("account details: export private keys", () => {
  const BIP84 = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

  test("returns the standard keys for a phrase account, only with the right password", async () => {
    const w = await make();
    await w.importWallet(TEST_MNEMONIC, PASSWORD);
    await expect(w.exportPrivateKeys(TEST_ACCOUNTS[0]!, "wrong-password")).rejects.toMatchObject({ code: "WRONG_PASSWORD" });
    const keys = await w.exportPrivateKeys(TEST_ACCOUNTS[0]!, PASSWORD);
    expect(keys.evm).toBe(TEST_PRIVATE_KEYS[0]);
    expect(Object.keys(keys.btc!)).toEqual(["btc", "btc-testnet4"]);
  });

  test("Bitcoin key matches the official BIP-84 vector (WIF)", async () => {
    const w = await make();
    await w.importWallet(BIP84, PASSWORD);
    const a = (await w.getAccounts())[0]!;
    const keys = await w.exportPrivateKeys(a.address, PASSWORD);
    expect(keys.btc!.btc).toBe("KyZpNDKnfs94vbrwhJneDi77V6jF64PWPF8x5cdJb8ifgg2DUc9d");
    expect(keys.btc!["btc-testnet4"]).toMatch(/^c[1-9A-HJ-NP-Za-km-z]{51}$/); // testnet WIF prefix
  });

  test("imported accounts have only their EVM key; locked wallets refuse", async () => {
    const w = await make();
    await w.importWallet(TEST_MNEMONIC, PASSWORD);
    const imported = await w.importPrivateKey(OTHER_PRIVATE_KEY);
    const keys = await w.exportPrivateKeys(imported.address, PASSWORD);
    expect(keys).toEqual({ address: OTHER_ADDRESS, evm: OTHER_PRIVATE_KEY });
    await w.lock();
    await expect(w.exportPrivateKeys(imported.address, PASSWORD)).rejects.toMatchObject({ code: "LOCKED" });
  });
});

describe("resumable backup after creating a wallet", () => {
  test("available until confirmed, dismissed or locked; never for imported wallets", async () => {
    const w = await make();
    const { phrase, confirmIndexes } = await w.createWallet(PASSWORD);
    expect(await w.getPendingBackup()).toEqual({ phrase, confirmIndexes });

    await w.dismissPendingBackup();
    expect(await w.getPendingBackup()).toBeNull();

    const w2 = await make();
    const c2 = await w2.createWallet(PASSWORD);
    await w2.lock();
    expect(await w2.getPendingBackup()).toBeNull();
    await w2.unlock(PASSWORD);
    expect(await w2.getPendingBackup()).toBeNull(); // a lock ends it; the password route remains

    const w3 = await make();
    const c3 = await w3.createWallet(PASSWORD);
    await w3.confirmBackup(c3.confirmIndexes.map((index) => ({ index, word: c3.phrase[index]! })));
    expect(await w3.getPendingBackup()).toBeNull();
    void c2;

    const w4 = await make();
    await w4.importWallet(TEST_MNEMONIC, PASSWORD);
    expect(await w4.getPendingBackup()).toBeNull();
  });
});
