import { describe, expect, test } from "vitest";
import { createVault, decryptWithVek, openVault, rewrapVek, updateVaultData } from "../../src";
import { FAST_KDF, PASSWORD } from "../helpers/fixtures";

const secrets = { mnemonic: "a b c", hdCount: 1, imported: [] };

describe("vault", () => {
  test("round-trips secrets with the right password", async () => {
    const { blob } = await createVault(secrets, PASSWORD, FAST_KDF);
    expect(JSON.stringify(blob)).not.toContain("a b c");
    const { secrets: out } = await openVault(blob, PASSWORD);
    expect(out).toEqual(secrets);
  });

  test("rejects a wrong password", async () => {
    const { blob } = await createVault(secrets, PASSWORD, FAST_KDF);
    await expect(openVault(blob, "wrong-password")).rejects.toMatchObject({ code: "WRONG_PASSWORD" });
  });

  test("detects tampered ciphertext (AES-GCM tag)", async () => {
    const { blob } = await createVault(secrets, PASSWORD, FAST_KDF);
    const ct = blob.data.ct;
    const tampered = { ...blob, data: { ...blob.data, ct: (ct[0] === "A" ? "B" : "A") + ct.slice(1) } };
    await expect(openVault(tampered, PASSWORD)).rejects.toMatchObject({ code: "VAULT_CORRUPT" });
  });

  test("uses a fresh salt and IV every time", async () => {
    const a = await createVault(secrets, PASSWORD, FAST_KDF);
    const b = await createVault(secrets, PASSWORD, FAST_KDF);
    expect(a.blob.kdf.salt).not.toBe(b.blob.kdf.salt);
    expect(a.blob.data.iv).not.toBe(b.blob.data.iv);
  });

  test("updates data under the same vault key", async () => {
    const { blob, vek } = await createVault(secrets, PASSWORD, FAST_KDF);
    const next = await updateVaultData(blob, vek, { ...secrets, hdCount: 3 });
    expect((await openVault<typeof secrets>(next, PASSWORD)).secrets.hdCount).toBe(3);
    expect((await decryptWithVek<typeof secrets>(next, vek)).hdCount).toBe(3);
  });

  test("changing the password re-wraps only the vault key", async () => {
    const { blob, vek } = await createVault(secrets, PASSWORD, FAST_KDF);
    const next = await rewrapVek(blob, vek, "new-password-123");
    expect(next.data).toEqual(blob.data);
    await expect(openVault(next, PASSWORD)).rejects.toMatchObject({ code: "WRONG_PASSWORD" });
    expect((await openVault(next, "new-password-123")).secrets).toEqual(secrets);
  });
});
