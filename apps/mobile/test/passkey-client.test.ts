import { beforeEach, describe, expect, test, vi } from "vitest";
import type { WalletState } from "@acf/core";

/**
 * Fingerprint unlock, as the screens use it (src/host/passkey-client.ts).
 * The native BiometricVault plugin and the wallet API are fakes: these tests check what the app
 * does with each answer from the phone (success, cancel, lockout, fingerprints changed...).
 */
const native = vi.hoisted(() => ({ platform: "android", isNative: true }));

vi.mock("@capacitor/core", () => ({
  Capacitor: { getPlatform: () => native.platform, isNativePlatform: () => native.isNative },
  registerPlugin: () => ({}),
}));

vi.mock("../src/host/biometric-vault", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/host/biometric-vault")>()),
  BiometricVault: { status: vi.fn(), create: vi.fn(), get: vi.fn(), remove: vi.fn() },
}));

vi.mock("../src/host/api-client", () => ({
  api: { enableDeviceUnlock: vi.fn(), unlockWithDeviceKey: vi.fn(), disableDeviceUnlock: vi.fn() },
}));

const { BiometricVault } = await import("../src/host/biometric-vault");
const { api } = await import("../src/host/api-client");
const client = await import("../src/host/passkey-client");

const vault = vi.mocked(BiometricVault);
const wallet = vi.mocked(api);
const SECRET = "c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0LXNlY3I=";

/** A rejection the way Capacitor delivers a native error: message plus `code`. */
const nativeError = (code: string, message = code) => Object.assign(new Error(message), { code });

beforeEach(() => {
  vi.clearAllMocks();
  native.isNative = true;
  vault.status.mockResolvedValue({ available: true, reason: "", enrolled: false });
  vault.create.mockResolvedValue({ secret: SECRET });
  vault.get.mockResolvedValue({ secret: SECRET });
  vault.remove.mockResolvedValue(undefined);
  wallet.enableDeviceUnlock.mockResolvedValue(undefined);
  wallet.unlockWithDeviceKey.mockResolvedValue(undefined);
  wallet.disableDeviceUnlock.mockResolvedValue(undefined);
});

describe("names and state", () => {
  test("Android says Fingerprint", () => {
    expect(client.passkeyOs).toBe("android");
    expect(client.biometricName).toBe("Fingerprint");
  });

  test("the toggle follows the wallet's deviceUnlock, not the extension's passkey flag", () => {
    const state = (deviceUnlock: boolean, passkeyUnlock: boolean) => ({ deviceUnlock, passkeyUnlock }) as WalletState;
    expect(client.biometricEnabled(state(true, false))).toBe(true);
    expect(client.biometricEnabled(state(false, true))).toBe(false);
  });
});

describe("passkeySupported", () => {
  test("in a desktop browser (pnpm mobile:dev): no, and the plugin isn't called", async () => {
    native.isNative = false;
    expect(await client.passkeySupported()).toBe(false);
    expect(vault.status).not.toHaveBeenCalled();
  });

  test("on the phone: whatever the plugin says", async () => {
    expect(await client.passkeySupported()).toBe(true);
    vault.status.mockResolvedValue({ available: false, reason: "No fingerprint", enrolled: false });
    expect(await client.passkeySupported()).toBe(false);
  });

  test("a plugin error counts as not supported", async () => {
    vault.status.mockRejectedValue(new Error("plugin missing"));
    expect(await client.passkeySupported()).toBe(false);
  });
});

describe("turning it on (setupPasskey)", () => {
  test("fingerprint, then the wallet wraps its key with the phone's secret", async () => {
    await client.setupPasskey("pw");
    expect(vault.create).toHaveBeenCalledOnce();
    expect(wallet.enableDeviceUnlock).toHaveBeenCalledWith("pw", SECRET);
    expect(vault.remove).not.toHaveBeenCalled();
  });

  test("no password: nothing happens", async () => {
    await expect(client.setupPasskey("")).rejects.toThrow("Enter your password");
    expect(vault.create).not.toHaveBeenCalled();
  });

  test("wrong password: the new phone key is deleted and the wallet's error comes through", async () => {
    wallet.enableDeviceUnlock.mockRejectedValue(nativeError("WRONG_PASSWORD", "Wrong password"));
    await expect(client.setupPasskey("bad")).rejects.toMatchObject({ code: "WRONG_PASSWORD" });
    expect(vault.remove).toHaveBeenCalledOnce();
  });

  test("cancelled at the fingerprint prompt: the wallet isn't touched and no error is shown", async () => {
    vault.create.mockRejectedValue(nativeError("CANCELLED"));
    const err = await client.setupPasskey("pw").catch((e: unknown) => e);
    expect(client.isPasskeyCancel(err)).toBe(true);
    expect(wallet.enableDeviceUnlock).not.toHaveBeenCalled();
  });
});

describe("unlocking (unlockWithPasskey)", () => {
  test("fingerprint, then the wallet unlocks with the secret", async () => {
    await client.unlockWithPasskey();
    expect(wallet.unlockWithDeviceKey).toHaveBeenCalledWith(SECRET);
  });

  test('"Use password": a cancel, and fingerprint unlock stays on', async () => {
    vault.get.mockRejectedValue(nativeError("CANCELLED"));
    const err = await client.unlockWithPasskey().catch((e: unknown) => e);
    expect(client.isPasskeyCancel(err)).toBe(true);
    expect(wallet.disableDeviceUnlock).not.toHaveBeenCalled();
    expect(wallet.unlockWithDeviceKey).not.toHaveBeenCalled();
  });

  test.each(["INVALIDATED", "NOT_ENROLLED"])("phone key gone (%s): the wallet's copy is turned off too", async (code) => {
    vault.get.mockRejectedValue(nativeError(code));
    await expect(client.unlockWithPasskey()).rejects.toMatchObject({ code });
    expect(wallet.disableDeviceUnlock).toHaveBeenCalledOnce();
    expect(wallet.unlockWithDeviceKey).not.toHaveBeenCalled();
  });

  test("too many attempts: a clear message, and the feature stays on", async () => {
    vault.get.mockRejectedValue(nativeError("LOCKOUT"));
    await expect(client.unlockWithPasskey()).rejects.toThrow("Too many attempts. Unlock with your password.");
    expect(wallet.disableDeviceUnlock).not.toHaveBeenCalled();
  });

  test("secret no longer opens the vault: turned off on both sides, with a message", async () => {
    wallet.unlockWithDeviceKey.mockRejectedValue(nativeError("DEVICE_KEY_INVALID"));
    await expect(client.unlockWithPasskey()).rejects.toThrow(/stopped working/);
    expect(wallet.disableDeviceUnlock).toHaveBeenCalledOnce();
    expect(vault.remove).toHaveBeenCalledOnce();
  });

  test("other wallet errors pass through without turning anything off", async () => {
    wallet.unlockWithDeviceKey.mockRejectedValue(nativeError("NO_WALLET"));
    await expect(client.unlockWithPasskey()).rejects.toMatchObject({ code: "NO_WALLET" });
    expect(wallet.disableDeviceUnlock).not.toHaveBeenCalled();
    expect(vault.remove).not.toHaveBeenCalled();
  });
});

describe("turning it off (disableBiometricUnlock)", () => {
  test("removes the wallet's copy, then the phone key", async () => {
    await client.disableBiometricUnlock();
    expect(wallet.disableDeviceUnlock).toHaveBeenCalledOnce();
    expect(vault.remove).toHaveBeenCalledOnce();
  });

  test("a failure deleting the phone key doesn't fail the switch", async () => {
    vault.remove.mockRejectedValue(new Error("keystore busy"));
    await expect(client.disableBiometricUnlock()).resolves.toBeUndefined();
  });

  test("if the wallet refuses, the phone key is kept so the two stay in step", async () => {
    wallet.disableDeviceUnlock.mockRejectedValue(new Error("storage error"));
    await expect(client.disableBiometricUnlock()).rejects.toThrow("storage error");
    expect(vault.remove).not.toHaveBeenCalled();
  });
});
