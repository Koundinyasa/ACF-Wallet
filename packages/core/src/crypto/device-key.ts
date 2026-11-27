import { decodeBase64 } from "ethers";
import { WalletError } from "../errors";
import type { EncryptedBox } from "./vault";

/**
 * Device biometric unlock (fingerprint / face on Android, Touch ID / Face ID on iOS):
 *
 *   device secret (32 random bytes, kept by the OS encrypted under a hardware-backed key that
 *   only works after a biometric check: Android Keystore + BiometricPrompt, iOS Keychain)
 *     --HKDF-SHA256(salt = record id, info = "acf-wallet:device:vek:v1")--> AES-256-GCM key
 *     --wraps--> the vault key (VEK)
 *
 * Same idea as passkey unlock (crypto/passkey.ts) with the OS keystore in place of WebAuthn PRF.
 * The secret is never stored by the wallet. Without it, this record opens nothing.
 */

export const DEVICE_HKDF_INFO = "acf-wallet:device:vek:v1";
export const DEVICE_SECRET_BYTES = 32;

/** Stored in the vault blob (nothing here is secret on its own). */
export interface DeviceUnlockRecord {
  /** base64url random id, also the HKDF salt */
  id: string;
  /** VEK encrypted under the device-derived key */
  wrappedVek: EncryptedBox;
  createdAt: number;
}

const subtle = () => {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error("WebCrypto is not available in this runtime");
  return s;
};

const ab = (u: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(u);

/** Decodes the base64 secret from the platform. Refuses anything that isn't exactly 32 bytes. */
export function parseDeviceSecret(secretB64: unknown): Uint8Array {
  let bytes: Uint8Array;
  try {
    if (typeof secretB64 !== "string") throw new Error();
    bytes = decodeBase64(secretB64);
  } catch {
    throw new WalletError("DEVICE_KEY_INVALID", "The device did not return a valid unlock key");
  }
  if (bytes.length !== DEVICE_SECRET_BYTES) {
    throw new WalletError("DEVICE_KEY_INVALID", "The device did not return a valid unlock key");
  }
  return bytes;
}

export async function deriveDeviceKey(secret: Uint8Array, id: Uint8Array): Promise<CryptoKey> {
  const ikm = await subtle().importKey("raw", ab(secret), "HKDF", false, ["deriveKey"]);
  return subtle().deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: ab(id), info: new TextEncoder().encode(DEVICE_HKDF_INFO) },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}
