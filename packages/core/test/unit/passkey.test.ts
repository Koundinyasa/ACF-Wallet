import { describe, expect, test } from "vitest";
import {
  AcfWallet,
  MemoryStorage,
  bytesToB64url,
  b64urlToBytes,
  type PasskeyAssertion,
  type PasskeyRegistration,
  type Platform,
} from "../../src";
import { FAST_KDF, PASSWORD, TEST_ACCOUNTS, TEST_MNEMONIC } from "../helpers/fixtures";

const RP_ID = "acfwalletextensionid";
const ORIGIN = `chrome-extension://${RP_ID}`;
const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();

/**
 * Software authenticator: a real P-256 credential and a PRF = HMAC-SHA256(device secret, salt),
 * which is what a platform authenticator's hmac-secret does inside its secure hardware.
 */
async function softAuthenticator() {
  const keys = (await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const deviceSecret = crypto.getRandomValues(new Uint8Array(32));
  const credentialId = bytesToB64url(crypto.getRandomValues(new Uint8Array(16)));
  let counter = 0;
  const hmacKey = await subtle.importKey("raw", deviceSecret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const prf = async (salt: string) => new Uint8Array(await subtle.sign("HMAC", hmacKey, b64urlToBytes(salt)));

  const register = async (createChallenge: string, origin = ORIGIN): Promise<PasskeyRegistration> => ({
    credentialId,
    clientDataJSON: bytesToB64url(enc.encode(JSON.stringify({ type: "webauthn.create", challenge: createChallenge, origin }))),
    publicKey: bytesToB64url(new Uint8Array(await subtle.exportKey("spki", keys.publicKey))),
    alg: -7,
  });

  const assert = async (
    challenge: string,
    prfSalt: string,
    o: { origin?: string; rpId?: string; flags?: number; count?: number; tamper?: boolean } = {},
  ): Promise<PasskeyAssertion> => {
    const authData = new Uint8Array(37);
    authData.set(new Uint8Array(await subtle.digest("SHA-256", enc.encode(o.rpId ?? RP_ID))));
    authData[32] = o.flags ?? 0x05; // user present + user verified
    new DataView(authData.buffer).setUint32(33, o.count ?? counter++);
    const clientData = enc.encode(JSON.stringify({ type: "webauthn.get", challenge, origin: o.origin ?? ORIGIN }));
    const signed = new Uint8Array([...authData, ...new Uint8Array(await subtle.digest("SHA-256", clientData))]);
    const raw = new Uint8Array(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, signed));
    if (o.tamper) authData[36] = authData[36]! ^ 1; // changes the counter after signing
    return {
      credentialId,
      clientDataJSON: bytesToB64url(clientData),
      authenticatorData: bytesToB64url(authData),
      signature: bytesToB64url(rawToDer(raw)),
      prfFirst: bytesToB64url(await prf(prfSalt)),
    };
  };
  return { register, assert, credentialId };
}

/** WebAuthn signatures are DER; WebCrypto produces raw r||s. */
function rawToDer(raw: Uint8Array): Uint8Array {
  const int = (b: Uint8Array) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    let v = b.slice(i);
    if (v[0]! & 0x80) v = new Uint8Array([0, ...v]);
    return new Uint8Array([0x02, v.length, ...v]);
  };
  const r = int(raw.slice(0, 32));
  const s = int(raw.slice(32));
  return new Uint8Array([0x30, r.length + s.length, ...r, ...s]);
}

const newPlatform = (): Platform => ({ persistent: new MemoryStorage(), session: new MemoryStorage() });

async function setup(platform = newPlatform()) {
  const w = await AcfWallet.create(platform, { pbkdf2Iterations: FAST_KDF, passkey: { rpId: RP_ID, origin: ORIGIN } });
  await w.importWallet(TEST_MNEMONIC, PASSWORD);
  const auth = await softAuthenticator();
  const opts = await w.beginPasskeySetup(PASSWORD);
  await w.finishPasskeySetup({ registration: await auth.register(opts.createChallenge), assertion: await auth.assert(opts.getChallenge, opts.prfSalt) });
  return { w, auth, platform };
}

async function unlockWith(w: AcfWallet, auth: Awaited<ReturnType<typeof softAuthenticator>>, o = {}) {
  const u = await w.beginPasskeyUnlock();
  return w.unlockWithPasskey(await auth.assert(u.challenge, u.prfSalt, o));
}

describe("passkey (Touch ID) unlock", () => {
  test("set up, lock, unlock with the passkey; password keeps working", async () => {
    const { w, auth } = await setup();
    expect((await w.getState()).passkeyUnlock).toBe(true);
    await w.lock();
    await unlockWith(w, auth);
    expect((await w.getState()).unlocked).toBe(true);
    expect((await w.getAccounts())[0]!.address).toBe(TEST_ACCOUNTS[0]);
    await w.lock();
    await w.unlock(PASSWORD);
    expect((await w.getState()).unlocked).toBe(true);
  });

  test("setup needs the password and an unlocked wallet", async () => {
    const w = await AcfWallet.create(newPlatform(), { pbkdf2Iterations: FAST_KDF, passkey: { rpId: RP_ID, origin: ORIGIN } });
    await w.importWallet(TEST_MNEMONIC, PASSWORD);
    await expect(w.beginPasskeySetup("wrong-password")).rejects.toMatchObject({ code: "WRONG_PASSWORD" });
    await w.lock();
    await expect(w.beginPasskeySetup(PASSWORD)).rejects.toMatchObject({ code: "LOCKED" });
  });

  test("another passkey, or the right passkey with the wrong PRF secret, cannot unlock", async () => {
    const { w } = await setup();
    await w.lock();
    const stranger = await softAuthenticator();
    const u = await w.beginPasskeyUnlock();
    await expect(w.unlockWithPasskey(await stranger.assert(u.challenge, u.prfSalt))).rejects.toMatchObject({ code: "PASSKEY_INVALID" });
    expect((await w.getState()).unlocked).toBe(false);
  });

  test("a valid signature with the wrong PRF secret still cannot decrypt the vault key", async () => {
    const { w, auth } = await setup();
    await w.lock();
    const u = await w.beginPasskeyUnlock();
    const signedOk = await auth.assert(u.challenge, u.prfSalt);
    // PRF output is not covered by the signature; only the right secret derives the right key.
    const wrongPrf = { ...signedOk, prfFirst: bytesToB64url(crypto.getRandomValues(new Uint8Array(32))) };
    await expect(w.unlockWithPasskey(wrongPrf)).rejects.toThrow("This passkey can't unlock the wallet. Use your password.");
    expect((await w.getState()).unlocked).toBe(false);
  });

  test("rejects replayed, foreign-origin, other-site, unverified and tampered assertions", async () => {
    const { w, auth } = await setup();
    await w.lock();
    const u = await w.beginPasskeyUnlock();
    const good = await auth.assert(u.challenge, u.prfSalt);
    await w.unlockWithPasskey(good);
    await w.lock();
    await expect(w.unlockWithPasskey(good)).rejects.toThrow(/expired/); // challenge is single-use
    for (const bad of [{ origin: "https://evil.example" }, { rpId: "evil.example" }, { flags: 0x01 }, { tamper: true }]) {
      await expect(unlockWith(w, auth, bad)).rejects.toMatchObject({ code: "PASSKEY_INVALID" });
    }
    expect((await w.getState()).unlocked).toBe(false);
  });

  test("a counter that goes backwards is refused (cloned authenticator)", async () => {
    const { w, auth } = await setup();
    await w.lock();
    await unlockWith(w, auth, { count: 50 });
    await w.lock();
    await expect(unlockWith(w, auth, { count: 10 })).rejects.toThrow(/counter/);
  });

  test("survives a password change and a worker restart; disable removes it; nothing secret is stored", async () => {
    const { w, auth, platform } = await setup();
    await w.changePassword(PASSWORD, "a-new-password-123");
    await w.lock();
    const restarted = await AcfWallet.create(platform, { pbkdf2Iterations: FAST_KDF, passkey: { rpId: RP_ID, origin: ORIGIN } });
    await unlockWith(restarted, auth);
    expect((await restarted.getState()).unlocked).toBe(true);

    const stored = JSON.stringify(await platform.persistent.get("vault"));
    const prf = (await auth.assert("x", (await platform.persistent.get<{ passkey: { prfSalt: string } }>("vault"))!.passkey.prfSalt)).prfFirst;
    expect(stored).not.toContain(prf);

    await restarted.disablePasskeyUnlock();
    expect((await restarted.getState()).passkeyUnlock).toBe(false);
    await restarted.lock();
    await expect(restarted.beginPasskeyUnlock()).rejects.toMatchObject({ code: "PASSKEY_NOT_ENABLED" });
  });

  test("not available unless the platform configures it", async () => {
    const w = await AcfWallet.create(newPlatform(), { pbkdf2Iterations: FAST_KDF });
    await w.importWallet(TEST_MNEMONIC, PASSWORD);
    await expect(w.beginPasskeySetup(PASSWORD)).rejects.toMatchObject({ code: "NOT_SUPPORTED" });
  });
});
