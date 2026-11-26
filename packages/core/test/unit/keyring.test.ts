import { verifyMessage, verifyTypedData, Transaction } from "ethers";
import { describe, expect, test } from "vitest";
import { Keyring } from "../../src";
import { TEST_ACCOUNTS, TEST_MNEMONIC, TEST_PRIVATE_KEYS } from "../helpers/fixtures";

describe("keyring", () => {
  test("derives standard addresses at m/44'/60'/0'/0/n (same as MetaMask)", () => {
    const k = Keyring.fromNewPhrase(TEST_MNEMONIC);
    k.addHdAccount();
    k.addHdAccount();
    expect(k.accounts().map((a) => a.address)).toEqual(TEST_ACCOUNTS);
    expect(k.accounts()[2]).toMatchObject({ type: "hd", index: 2, path: "m/44'/60'/0'/0/2", name: "Account 3" });
  });

  test("serialize -> new Keyring restores the same accounts", () => {
    const k = Keyring.fromNewPhrase(TEST_MNEMONIC);
    k.addHdAccount();
    k.importPrivateKey(TEST_PRIVATE_KEYS[1]!.slice(2)); // without 0x
    const restored = new Keyring(k.serialize());
    expect(restored.accounts()).toEqual(k.accounts());
  });

  test("imports a private key once and labels it", () => {
    const k = new Keyring({ mnemonic: null, hdCount: 0, imported: [] });
    const a = k.importPrivateKey(TEST_PRIVATE_KEYS[0]!);
    const again = k.importPrivateKey(TEST_PRIVATE_KEYS[0]!);
    expect(a).toMatchObject({ address: TEST_ACCOUNTS[0], type: "imported", name: "Imported 1" });
    expect(again.address).toBe(a.address);
    expect(k.accounts()).toHaveLength(1);
  });

  test("rejects malformed private keys", () => {
    const k = new Keyring({ mnemonic: null, hdCount: 0, imported: [] });
    expect(() => k.importPrivateKey("0x1234")).toThrowError(/32 bytes/);
  });

  test("personal_sign: text and hex payloads verify", async () => {
    const k = Keyring.fromNewPhrase(TEST_MNEMONIC);
    const sig = await k.signMessage(TEST_ACCOUNTS[0]!, "Hello ACF");
    expect(verifyMessage("Hello ACF", sig)).toBe(TEST_ACCOUNTS[0]);
    const hexSig = await k.signMessage(TEST_ACCOUNTS[0]!, "0x48656c6c6f"); // "Hello"
    expect(verifyMessage("Hello", hexSig)).toBe(TEST_ACCOUNTS[0]);
  });

  test("eth_signTypedData_v4 ignores EIP712Domain in types and verifies", async () => {
    const k = Keyring.fromNewPhrase(TEST_MNEMONIC);
    const domain = { name: "ACF", version: "1", chainId: 31337, verifyingContract: "0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC" };
    const types = { Mail: [{ name: "contents", type: "string" }] };
    const message = { contents: "hi" };
    const sig = await k.signTypedData(TEST_ACCOUNTS[0]!, {
      domain,
      types: { EIP712Domain: [{ name: "name", type: "string" }], ...types },
      message,
    });
    expect(verifyTypedData(domain, types, message, sig)).toBe(TEST_ACCOUNTS[0]);
  });

  test("signs EIP-1559 transactions", async () => {
    const k = Keyring.fromNewPhrase(TEST_MNEMONIC);
    const raw = await k.signTransaction(TEST_ACCOUNTS[0]!, {
      to: TEST_ACCOUNTS[1],
      value: 1n,
      nonce: 0,
      gasLimit: 21000n,
      maxFeePerGas: 2n * 10n ** 9n,
      maxPriorityFeePerGas: 10n ** 9n,
      chainId: 31337,
      type: 2,
    });
    expect(Transaction.from(raw).from).toBe(TEST_ACCOUNTS[0]);
  });

  test("unknown account cannot sign", async () => {
    const k = Keyring.fromNewPhrase(TEST_MNEMONIC);
    await expect(k.signMessage(TEST_ACCOUNTS[2]!, "x")).rejects.toMatchObject({ code: "UNKNOWN_ACCOUNT" });
  });
});
