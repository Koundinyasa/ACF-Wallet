import type { PasskeyAssertion, WalletState } from "@acf/core";
import { api } from "./api-client";
import { viewMode } from "./view-mode";

/**
 * Browser side of Touch ID / passkey unlock. WebAuthn only works in pages (not the service
 * worker), so the popup / side panel / approval window run the ceremony and send the result to
 * the background, which verifies it and unwraps the vault key. Same flow as MetaMask's.
 */

const toBytes = (b64url: string) => {
  const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64url.length + 3) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
};
const toB64url = (buf: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

type PrfOutputs = { prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } } };

type Os = "windows" | "macos" | "other";

/** OS from the browser (same idea as MetaMask's passkey-auth-method). */
export const passkeyOs: Os = (() => {
  const hint = `${(navigator as unknown as { userAgentData?: { platform?: string } }).userAgentData?.platform ?? ""} ${navigator.platform ?? ""} ${navigator.userAgent}`;
  if (/win/i.test(hint)) return "windows";
  if (/mac/i.test(hint)) return "macos";
  return "other";
})();

/** "Windows Hello" on Windows, "Touch ID" on Macs, "biometrics" elsewhere (like MetaMask). */
export const biometricName = passkeyOs === "windows" ? "Windows Hello" : passkeyOs === "macos" ? "Touch ID" : "biometrics";

/**
 * What the screens need to know about biometric unlock. The mobile app has its own version of
 * this module (apps/mobile/src/host/passkey-client.ts) backed by the phone's fingerprint sensor.
 */
export const biometricEnabled = (s: WalletState): boolean => s.passkeyUnlock;
export const disableBiometricUnlock = (): Promise<void> => api.disablePasskeyUnlock();
export const biometricText = {
  setupIntro: `Enter your password to set up ${biometricName}. You'll be asked to use ${biometricName} twice: once to create a passkey for PIKS, once to confirm it.`,
  setupNote: "The passkey only works in this browser on this device. Your password and recovery phrase keep working.",
  unavailable: `${biometricName} unlock isn't available in this browser or on this device.`,
};

/** Brave has no Google Password Manager, so don't suggest it there. */
const isBrave = typeof (navigator as unknown as { brave?: unknown }).brave !== "undefined";

/**
 * Where to save the passkey so it supports PRF. Shown when the chosen place can't
 * (MetaMask's "can't use passkeys saved here" message, adapted per OS and browser).
 */
export function passkeyProviderHint(): string {
  const gpm = isBrave ? "" : "Google Password Manager, ";
  if (passkeyOs === "windows") {
    return `Try again and save it to ${gpm}or a password manager that supports it (like 1Password). Saving to "this device" (Windows Hello) only works on Windows 11 with the latest updates.`;
  }
  if (passkeyOs === "macos") return `Try again and save it to iCloud Keychain, ${gpm}or a password manager like 1Password.`;
  return `Try again and save it to ${gpm}or a password manager that supports it (like 1Password).`;
}

const unsupportedHere = () => `PIKS can't use passkeys saved here. ${passkeyProviderHint()}`;

/** True when this browser + device can do passkey unlock with PRF (MetaMask's capability check). */
export async function passkeySupported(): Promise<boolean> {
  if (typeof PublicKeyCredential !== "function") return false;
  try {
    if (!(await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable())) return false;
    const getCaps = (PublicKeyCredential as unknown as { getClientCapabilities?: () => Promise<Record<string, boolean>> }).getClientCapabilities;
    if (getCaps) return (await getCaps())["extension:prf"] !== false;
    return true; // unknown: setup will refuse if PRF is missing
  } catch {
    return false;
  }
}

/** Cancelled by the user, or timed out: not worth an error message. */
export function isPasskeyCancel(err: unknown): boolean {
  const name = (err as { name?: string })?.name;
  return name === "NotAllowedError" || name === "AbortError";
}

/**
 * In the side panel a cancelled prompt is not always reported, so give up after 30 s
 * (the same workaround MetaMask ships).
 */
function ceremonySignal(): { signal?: AbortSignal; done: () => void } {
  if (viewMode !== "panel") return { done: () => {} };
  const ctrl = new AbortController();
  const t = window.setTimeout(() => ctrl.abort(new DOMException("Timed out", "AbortError")), 30_000);
  return { signal: ctrl.signal, done: () => window.clearTimeout(t) };
}

async function getAssertion(challenge: string, credentialId: string, prfSalt: string): Promise<PasskeyAssertion> {
  const { signal, done } = ceremonySignal();
  try {
    const cred = (await navigator.credentials.get({
      signal,
      publicKey: {
        challenge: toBytes(challenge),
        allowCredentials: [{ type: "public-key", id: toBytes(credentialId) }],
        userVerification: "required",
        timeout: 60_000,
        extensions: { prf: { eval: { first: toBytes(prfSalt) } } } as AuthenticationExtensionsClientInputs,
      },
    })) as PublicKeyCredential | null;
    if (!cred) throw new DOMException("Cancelled", "NotAllowedError");
    const prf = (cred.getClientExtensionResults() as PrfOutputs).prf?.results?.first;
    if (!prf) throw new Error(unsupportedHere());
    const r = cred.response as AuthenticatorAssertionResponse;
    return {
      credentialId: toB64url(cred.rawId),
      clientDataJSON: toB64url(r.clientDataJSON),
      authenticatorData: toB64url(r.authenticatorData),
      signature: toB64url(r.signature),
      prfFirst: toB64url(prf),
    };
  } finally {
    done();
  }
}

/** Settings → turn on: password check, create the passkey, then one Touch ID use to get the PRF. */
export async function setupPasskey(password: string): Promise<void> {
  const o = await api.beginPasskeySetup(password);
  const { signal, done } = ceremonySignal();
  let cred: PublicKeyCredential | null;
  try {
    cred = (await navigator.credentials.create({
      signal,
      publicKey: {
        rp: { name: o.rpName },
        user: { id: toBytes(o.userId), name: o.userName, displayName: o.userName },
        challenge: toBytes(o.createChallenge),
        pubKeyCredParams: [
          { type: "public-key", alg: -7 },
          { type: "public-key", alg: -257 },
        ],
        authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required", residentKey: "preferred" },
        attestation: "none",
        timeout: 60_000,
        extensions: { prf: { eval: { first: toBytes(o.prfSalt) } } } as AuthenticationExtensionsClientInputs,
      },
    })) as PublicKeyCredential | null;
  } finally {
    done();
  }
  if (!cred) throw new DOMException("Cancelled", "NotAllowedError");
  if (!(cred.getClientExtensionResults() as PrfOutputs).prf?.enabled) {
    throw new Error(unsupportedHere());
  }
  const resp = cred.response as AuthenticatorAttestationResponse;
  const publicKey = resp.getPublicKey();
  if (!publicKey) throw new Error("Unsupported passkey type");
  const registration = {
    credentialId: toB64url(cred.rawId),
    clientDataJSON: toB64url(resp.clientDataJSON),
    publicKey: toB64url(publicKey),
    alg: resp.getPublicKeyAlgorithm(),
  };
  const assertion = await getAssertion(o.getChallenge, registration.credentialId, o.prfSalt);
  await api.finishPasskeySetup({ registration, assertion });
}

/** Lock screen: one Touch ID prompt, then the background verifies and unlocks. */
export async function unlockWithPasskey(): Promise<void> {
  const o = await api.beginPasskeyUnlock();
  await api.unlockWithPasskey(await getAssertion(o.challenge, o.credentialId, o.prfSalt));
}
