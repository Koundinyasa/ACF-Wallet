import { decodeBase64, encodeBase64 } from "ethers";
import { WalletError } from "../errors";
import type { EncryptedBox } from "./vault";

/**
 * Passkey (Touch ID / Windows Hello) unlock, the same design as MetaMask's PasskeyController:
 *
 *   PRF output (32 bytes, produced inside the authenticator only after user verification)
 *     --HKDF-SHA256(salt = credential id, info = "acf-wallet:passkey:vek:v1")--> AES-256-GCM key
 *     --wraps--> the vault key (VEK)
 *
 * The PRF output is never stored. Every assertion is verified here (signature, challenge,
 * origin, RP id, user-verified flag, sign counter) before its PRF output is used.
 */

export const PASSKEY_HKDF_INFO = "acf-wallet:passkey:vek:v1";
/** Challenges are single-use and expire quickly. */
export const PASSKEY_CHALLENGE_TTL_MS = 2 * 60_000;

/** Stored in the vault blob (nothing here is secret on its own). */
export interface PasskeyRecord {
  /** base64url credential id */
  credentialId: string;
  /** base64 SubjectPublicKeyInfo of the credential key, used to verify assertions */
  publicKey: string;
  /** COSE algorithm: -7 = ES256 (P-256), -257 = RS256 */
  alg: number;
  /** base64url salt sent as prf.eval.first so the authenticator reproduces the same output */
  prfSalt: string;
  /** VEK encrypted under the passkey-derived key */
  wrappedVek: EncryptedBox;
  signCount: number;
  createdAt: number;
}

/** What the page sends back after navigator.credentials.create() (base64url strings). */
export interface PasskeyRegistration {
  credentialId: string;
  clientDataJSON: string;
  /** base64url SPKI from response.getPublicKey() */
  publicKey: string;
  alg: number;
}

/** What the page sends back after navigator.credentials.get() (base64url strings). */
export interface PasskeyAssertion {
  credentialId: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
  /** clientExtensionResults.prf.results.first */
  prfFirst: string;
}

// ---------------------------------------------------------------- encoding

export function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]*$/.test(s)) throw new WalletError("PASSKEY_INVALID", "Malformed passkey data");
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  return new Uint8Array(decodeBase64(b64));
}

export function bytesToB64url(b: Uint8Array): string {
  return encodeBase64(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const subtle = () => {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error("WebCrypto is not available in this runtime");
  return s;
};
const ab = (u: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(u);
const sha256 = async (b: Uint8Array) => new Uint8Array(await subtle().digest("SHA-256", ab(b)));
const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

// ---------------------------------------------------------------- key derivation

/** AES-256-GCM key from the PRF output: HKDF-SHA256(ikm = PRF, salt = credential id). */
export async function derivePasskeyKey(prfOutput: Uint8Array, credentialId: Uint8Array): Promise<CryptoKey> {
  if (prfOutput.length < 32) throw new WalletError("PASSKEY_INVALID", "Passkey did not return a PRF secret");
  const ikm = await subtle().importKey("raw", ab(prfOutput), "HKDF", false, ["deriveKey"]);
  return subtle().deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: ab(credentialId), info: new TextEncoder().encode(PASSKEY_HKDF_INFO) },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

// ---------------------------------------------------------------- verification

interface ClientData {
  type: string;
  challenge: string;
  origin: string;
  crossOrigin?: boolean;
}

/** Checks clientDataJSON: ceremony type, our challenge, our extension origin. */
export function verifyClientData(clientDataB64url: string, expect: { type: "webauthn.create" | "webauthn.get"; challenge: string; origin: string }): Uint8Array {
  const raw = b64urlToBytes(clientDataB64url);
  let cd: ClientData;
  try {
    cd = JSON.parse(new TextDecoder().decode(raw)) as ClientData;
  } catch {
    throw new WalletError("PASSKEY_INVALID", "Malformed passkey response");
  }
  if (cd.type !== expect.type) throw new WalletError("PASSKEY_INVALID", "Unexpected passkey ceremony");
  if (cd.challenge !== expect.challenge) throw new WalletError("PASSKEY_INVALID", "Passkey challenge mismatch");
  if (cd.origin !== expect.origin) throw new WalletError("PASSKEY_INVALID", "Passkey response is from another origin");
  if (cd.crossOrigin) throw new WalletError("PASSKEY_INVALID", "Cross-origin passkey response");
  return raw;
}

/** DER ECDSA signature (WebAuthn) -> raw r||s (WebCrypto), 32 bytes each for P-256. */
export function derToRawEcdsa(der: Uint8Array, size = 32): Uint8Array<ArrayBuffer> {
  if (der[0] !== 0x30) throw new WalletError("PASSKEY_INVALID", "Bad passkey signature");
  let i = 2;
  const out = new Uint8Array(size * 2);
  for (let part = 0; part < 2; part++) {
    if (der[i] !== 0x02) throw new WalletError("PASSKEY_INVALID", "Bad passkey signature");
    const len = der[i + 1]!;
    let int = der.slice(i + 2, i + 2 + len);
    while (int.length > size && int[0] === 0) int = int.slice(1);
    if (int.length > size) throw new WalletError("PASSKEY_INVALID", "Bad passkey signature");
    out.set(int, part * size + (size - int.length));
    i += 2 + len;
  }
  return out;
}

/**
 * Full assertion check before its PRF output may be used.
 * Returns the authenticator's new sign counter.
 */
export async function verifyAssertion(
  a: PasskeyAssertion,
  cred: { credentialId: string; publicKey: string; alg: number; signCount: number },
  expect: { challenge: string; origin: string; rpId: string },
): Promise<number> {
  if (a.credentialId !== cred.credentialId) throw new WalletError("PASSKEY_INVALID", "Unknown passkey");
  const clientData = verifyClientData(a.clientDataJSON, { type: "webauthn.get", challenge: expect.challenge, origin: expect.origin });
  const authData = b64urlToBytes(a.authenticatorData);
  if (authData.length < 37) throw new WalletError("PASSKEY_INVALID", "Malformed authenticator data");

  // rpIdHash | flags | signCount
  if (!equal(authData.slice(0, 32), await sha256(new TextEncoder().encode(expect.rpId)))) {
    throw new WalletError("PASSKEY_INVALID", "Passkey belongs to another site");
  }
  const flags = authData[32]!;
  if (!(flags & 0x01)) throw new WalletError("PASSKEY_INVALID", "Passkey: user not present");
  if (!(flags & 0x04)) throw new WalletError("PASSKEY_INVALID", "Passkey: user not verified (Touch ID required)");
  const signCount = new DataView(authData.buffer, authData.byteOffset + 33, 4).getUint32(0);
  // Counters are optional (many platform passkeys always report 0); if used they must increase.
  if ((signCount !== 0 || cred.signCount !== 0) && signCount <= cred.signCount) {
    throw new WalletError("PASSKEY_INVALID", "Passkey counter did not increase (possible cloned passkey)");
  }

  const signed = new Uint8Array(authData.length + 32);
  signed.set(authData);
  signed.set(await sha256(clientData), authData.length);
  const spki = decodeBase64(cred.publicKey);
  const sig = b64urlToBytes(a.signature);
  let ok: boolean;
  if (cred.alg === -7) {
    const key = await subtle().importKey("spki", ab(spki), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    ok = await subtle().verify({ name: "ECDSA", hash: "SHA-256" }, key, derToRawEcdsa(sig), ab(signed));
  } else if (cred.alg === -257) {
    const key = await subtle().importKey("spki", ab(spki), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    ok = await subtle().verify("RSASSA-PKCS1-v1_5", key, sig, ab(signed));
  } else {
    throw new WalletError("PASSKEY_INVALID", "Unsupported passkey algorithm");
  }
  if (!ok) throw new WalletError("PASSKEY_INVALID", "Passkey signature is invalid");
  return signCount;
}
