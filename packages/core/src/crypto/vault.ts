import { decodeBase64, encodeBase64, toUtf8Bytes, toUtf8String } from "ethers";
import { WalletError } from "../errors";
import type { DeviceUnlockRecord } from "./device-key";
import type { PasskeyRecord } from "./passkey";

/**
 * Envelope encryption:
 *   secrets --AES-256-GCM(VEK)--> data
 *   VEK     --AES-256-GCM(KEK)--> wrappedVek,  KEK = PBKDF2-SHA256(password, salt)
 *
 * The random vault key (VEK) lets us add more unlock methods later (passkey PRF on the
 * extension, Keychain/Keystore biometrics on mobile) without re-encrypting the secrets,
 * and change the password by re-wrapping only the VEK.
 */

export const DEFAULT_PBKDF2_ITERATIONS = 600_000;

export interface EncryptedBox {
  iv: string; // base64, 12 bytes
  ct: string; // base64, ciphertext + GCM tag
}

export interface VaultBlob {
  version: 1;
  kdf: { name: "PBKDF2"; hash: "SHA-256"; iterations: number; salt: string };
  wrappedVek: EncryptedBox;
  data: EncryptedBox;
  /** Optional second wrapping of the VEK, opened by Touch ID / passkey (PRF). */
  passkey?: PasskeyRecord;
  /** Optional wrapping of the VEK opened by the phone's biometrics (Android Keystore / iOS Keychain). */
  device?: DeviceUnlockRecord;
}

const subtle = () => {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error("WebCrypto is not available in this runtime");
  return s;
};

/** Copies into a plain ArrayBuffer-backed view, as WebCrypto's types require. */
const ab = (u: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(u);

export function randomBytes(n: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
}

async function deriveKek(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const base = await subtle().importKey("raw", ab(toUtf8Bytes(password)), "PBKDF2", false, ["deriveKey"]);
  return subtle().deriveKey(
    { name: "PBKDF2", salt: ab(salt), iterations, hash: "SHA-256" },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function importAesKey(raw: Uint8Array): Promise<CryptoKey> {
  return subtle().importKey("raw", ab(raw), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function seal(key: CryptoKey, plaintext: Uint8Array): Promise<EncryptedBox> {
  const iv = randomBytes(12);
  const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv }, key, ab(plaintext)));
  return { iv: encodeBase64(iv), ct: encodeBase64(ct) };
}

async function open(key: CryptoKey, box: EncryptedBox): Promise<Uint8Array> {
  const pt = await subtle().decrypt(
    { name: "AES-GCM", iv: ab(decodeBase64(box.iv)) },
    key,
    ab(decodeBase64(box.ct)),
  );
  return new Uint8Array(pt);
}

/** AES-GCM seal/open with an already-derived key (used for the passkey-wrapped VEK). */
export const sealWithKey = (key: CryptoKey, plaintext: Uint8Array) => seal(key, plaintext);
export const openWithKey = (key: CryptoKey, box: EncryptedBox) => open(key, box);

/** Creates a new vault. Returns the blob to persist and the VEK to keep in session storage. */
export async function createVault<T>(
  secrets: T,
  password: string,
  iterations = DEFAULT_PBKDF2_ITERATIONS,
): Promise<{ blob: VaultBlob; vek: Uint8Array }> {
  const vek = randomBytes(32);
  const salt = randomBytes(16);
  const kek = await deriveKek(password, salt, iterations);
  const wrappedVek = await seal(kek, vek);
  const data = await seal(await importAesKey(vek), toUtf8Bytes(JSON.stringify(secrets)));
  return {
    blob: { version: 1, kdf: { name: "PBKDF2", hash: "SHA-256", iterations, salt: encodeBase64(salt) }, wrappedVek, data },
    vek,
  };
}

/** Unwraps the VEK with the password. Throws WRONG_PASSWORD on failure. */
export async function unwrapVek(blob: VaultBlob, password: string): Promise<Uint8Array> {
  const kek = await deriveKek(password, decodeBase64(blob.kdf.salt), blob.kdf.iterations);
  try {
    return await open(kek, blob.wrappedVek);
  } catch {
    throw new WalletError("WRONG_PASSWORD", "Incorrect password");
  }
}

/** Decrypts the secrets with an already-unwrapped VEK. GCM also detects tampering. */
export async function decryptWithVek<T>(blob: VaultBlob, vek: Uint8Array): Promise<T> {
  try {
    const pt = await open(await importAesKey(vek), blob.data);
    return JSON.parse(toUtf8String(pt)) as T;
  } catch {
    throw new WalletError("VAULT_CORRUPT", "Vault could not be decrypted");
  }
}

export async function openVault<T>(blob: VaultBlob, password: string): Promise<{ secrets: T; vek: Uint8Array }> {
  const vek = await unwrapVek(blob, password);
  return { secrets: await decryptWithVek<T>(blob, vek), vek };
}

/** Re-encrypts updated secrets under the same VEK (e.g. after adding an account). */
export async function updateVaultData<T>(blob: VaultBlob, vek: Uint8Array, secrets: T): Promise<VaultBlob> {
  const data = await seal(await importAesKey(vek), toUtf8Bytes(JSON.stringify(secrets)));
  return { ...blob, data };
}

/** Changes the password by re-wrapping the VEK only. */
export async function rewrapVek(
  blob: VaultBlob,
  vek: Uint8Array,
  newPassword: string,
  iterations = blob.kdf.iterations,
): Promise<VaultBlob> {
  const salt = randomBytes(16);
  const kek = await deriveKek(newPassword, salt, iterations);
  return {
    ...blob,
    kdf: { name: "PBKDF2", hash: "SHA-256", iterations, salt: encodeBase64(salt) },
    wrappedVek: await seal(kek, vek),
  };
}
