import type { WalletState } from "@acf/core";
import { Capacitor } from "@capacitor/core";
import { api } from "./api-client";
import { BiometricVault, errorCode } from "./biometric-vault";

/**
 * Mobile version of apps/extension/lib/passkey-client.ts: the same functions the screens call,
 * backed by the phone's fingerprint sensor instead of WebAuthn passkeys.
 *
 *   turn on:  password -> fingerprint -> the OS releases a new 32-byte secret
 *             -> api.enableDeviceUnlock(password, secret) wraps a copy of the vault key with it
 *   unlock:   fingerprint -> the OS releases the secret -> api.unlockWithDeviceKey(secret)
 *
 * The secret only exists in memory for the length of one call.
 */
export type Os = "android" | "ios" | "other";
export const passkeyOs: Os = Capacitor.getPlatform() === "ios" ? "ios" : Capacitor.getPlatform() === "android" ? "android" : "other";
export const biometricName = passkeyOs === "ios" ? "Face ID / Touch ID" : "Fingerprint";

export const biometricEnabled = (s: WalletState): boolean => s.deviceUnlock;

export const biometricText = {
  setupIntro: `Enter your password, then confirm with your ${passkeyOs === "ios" ? "face or fingerprint" : "fingerprint"}.`,
  setupNote: "Fingerprint unlock only works on this phone. Your password and recovery phrase keep working. If you add or remove a fingerprint, turn it on again.",
  unavailable: "Fingerprint unlock isn't available on this phone. Add a fingerprint in your phone's Settings → Security, then come back here.",
};

export function passkeyProviderHint(): string {
  return "";
}

export async function passkeySupported(): Promise<boolean> {
  if (!Capacitor.isNativePlatform()) return false;
  try {
    return (await BiometricVault.status()).available;
  } catch {
    return false;
  }
}

/** The user closed the prompt or chose "Use password": not worth an error message. */
export function isPasskeyCancel(err: unknown): boolean {
  return errorCode(err) === "CANCELLED";
}

export async function setupPasskey(password: string): Promise<void> {
  if (!password) throw new Error("Enter your password");
  const { secret } = await BiometricVault.create({ title: "Turn on fingerprint unlock", subtitle: "Confirm with your fingerprint", cancel: "Cancel" });
  try {
    await api.enableDeviceUnlock(password, secret);
  } catch (e) {
    // Wrong password (or anything else): don't leave an unused key on the phone.
    await BiometricVault.remove().catch(() => {});
    throw e;
  }
}

export async function unlockWithPasskey(): Promise<void> {
  let secret: string;
  try {
    ({ secret } = await BiometricVault.get({ title: "Unlock PIKS", cancel: "Use password" }));
  } catch (e) {
    const code = errorCode(e);
    if (code === "INVALIDATED" || code === "NOT_ENROLLED") {
      // The phone's key is gone (fingerprints changed, or app data cleared): drop the wallet's copy too.
      await api.disableDeviceUnlock().catch(() => {});
    }
    if (code === "LOCKOUT") throw new Error("Too many attempts. Unlock with your password.");
    throw e;
  }
  try {
    await api.unlockWithDeviceKey(secret);
  } catch (e) {
    if (errorCode(e) === "DEVICE_KEY_INVALID") {
      await api.disableDeviceUnlock().catch(() => {});
      await BiometricVault.remove().catch(() => {});
      throw new Error("Fingerprint unlock stopped working. Unlock with your password and turn it on again in Settings.");
    }
    throw e;
  }
}

export async function disableBiometricUnlock(): Promise<void> {
  await api.disableDeviceUnlock();
  await BiometricVault.remove().catch(() => {});
}
