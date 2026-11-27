import { encodeBase64 } from "ethers";
import { describe, expect, test } from "vitest";
import { AcfWallet, MemoryStorage, type Platform, type VaultBlob } from "@acf/core";

/**
 * The wallet side of fingerprint unlock (@acf/core: enableDeviceUnlock, unlockWithDeviceKey,
 * disableDeviceUnlock), which the app uses through src/host/passkey-client.ts.
 */

/** Well-known public test phrase (Hardhat/Anvil default). Never use for real funds. */
const TEST_MNEMONIC = "test test test test test test test test test test test junk";
const TEST_ACCOUNTS = ["0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"];
const PASSWORD = "correct-horse-battery";
/** Fast KDF for tests only; the app uses 600,000. */
const FAST_KDF = 1_000;

const newPlatform = (): Platform => ({ persistent: new MemoryStorage(), session: new MemoryStorage() });
/** What Android Keystore / iOS Keychain hands over after a fingerprint: 32 random bytes, base64. */
const newSecret = () => encodeBase64(crypto.getRandomValues(new Uint8Array(32)));

async function setup(platform = newPlatform()) {
  const w = await AcfWallet.create(platform, { pbkdf2Iterations: FAST_KDF });
  await w.importWallet(TEST_MNEMONIC, PASSWORD);
  const secret = newSecret();
  await w.enableDeviceUnlock(PASSWORD, secret);
  return { w, secret, platform };
}

describe("device (fingerprint / Face ID) unlock", () => {
  test("set up, lock, unlock with the device secret; password keeps working", async () => {
    const { w, secret } = await setup();
    expect((await w.getState()).deviceUnlock).toBe(true);
    await w.lock();
    await w.unlockWithDeviceKey(secret);
    expect((await w.getState()).unlocked).toBe(true);
    expect((await w.getAccounts())[0]!.address).toBe(TEST_ACCOUNTS[0]);
    await w.lock();
    await w.unlock(PASSWORD);
    expect((await w.getState()).unlocked).toBe(true);
  });

  test("setup needs the right password and an unlocked wallet", async () => {
    const w = await AcfWallet.create(newPlatform(), { pbkdf2Iterations: FAST_KDF });
    await w.importWallet(TEST_MNEMONIC, PASSWORD);
    await expect(w.enableDeviceUnlock("wrong-password", newSecret())).rejects.toMatchObject({ code: "WRONG_PASSWORD" });
    await w.lock();
    await expect(w.enableDeviceUnlock(PASSWORD, newSecret())).rejects.toMatchObject({ code: "LOCKED" });
    expect((await w.getState()).deviceUnlock).toBe(false);
  });

  test("a different secret cannot unlock", async () => {
    const { w } = await setup();
    await w.lock();
    await expect(w.unlockWithDeviceKey(newSecret())).rejects.toMatchObject({ code: "DEVICE_KEY_INVALID" });
    expect((await w.getState()).unlocked).toBe(false);
  });

  test("malformed secrets are refused", async () => {
    const { w } = await setup();
    await w.lock();
    for (const bad of ["", "not base64!", encodeBase64(new Uint8Array(16)), encodeBase64(new Uint8Array(64)), 42 as unknown as string]) {
      await expect(w.unlockWithDeviceKey(bad)).rejects.toMatchObject({ code: "DEVICE_KEY_INVALID" });
    }
    await w.unlock(PASSWORD);
    await expect(w.enableDeviceUnlock(PASSWORD, encodeBase64(new Uint8Array(31)))).rejects.toMatchObject({ code: "DEVICE_KEY_INVALID" });
  });

  test("not set up: unlock is refused", async () => {
    const w = await AcfWallet.create(newPlatform(), { pbkdf2Iterations: FAST_KDF });
    await w.importWallet(TEST_MNEMONIC, PASSWORD);
    await w.lock();
    await expect(w.unlockWithDeviceKey(newSecret())).rejects.toMatchObject({ code: "DEVICE_UNLOCK_NOT_ENABLED" });
  });

  test("turning it off works while locked and removes the wrapped key", async () => {
    const { w, secret, platform } = await setup();
    await w.lock();
    await w.disableDeviceUnlock();
    expect((await w.getState()).deviceUnlock).toBe(false);
    expect((await platform.persistent.get<VaultBlob>("vault"))!.device).toBeUndefined();
    await expect(w.unlockWithDeviceKey(secret)).rejects.toMatchObject({ code: "DEVICE_UNLOCK_NOT_ENABLED" });
  });

  test("setting it up again replaces the old secret", async () => {
    const { w, secret: oldSecret } = await setup();
    const newer = newSecret();
    await w.enableDeviceUnlock(PASSWORD, newer);
    await w.lock();
    await expect(w.unlockWithDeviceKey(oldSecret)).rejects.toMatchObject({ code: "DEVICE_KEY_INVALID" });
    await w.unlockWithDeviceKey(newer);
    expect((await w.getState()).unlocked).toBe(true);
  });

  test("survives a password change and an app restart", async () => {
    const { w, secret, platform } = await setup();
    await w.changePassword(PASSWORD, "another-strong-password");
    const restarted = await AcfWallet.create({ persistent: platform.persistent, session: new MemoryStorage() }, { pbkdf2Iterations: FAST_KDF });
    expect((await restarted.getState()).unlocked).toBe(false);
    await restarted.unlockWithDeviceKey(secret);
    expect((await restarted.getState()).unlocked).toBe(true);
  });

  test("the vault never contains the secret or the plain vault key", async () => {
    const { secret, platform } = await setup();
    const stored = JSON.stringify(await platform.persistent.get("vault"));
    expect(stored).not.toContain(secret);
    expect(stored).toContain('"device"');
  });

  test("reset removes it", async () => {
    const { w } = await setup();
    await w.resetWallet();
    expect((await w.getState()).deviceUnlock).toBe(false);
  });
});
