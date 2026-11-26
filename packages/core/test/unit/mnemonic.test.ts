import { Mnemonic } from "ethers";
import { describe, expect, test } from "vitest";
import { NEW_PHRASE_WORDS, generatePhrase, isValidPhrase, normalizePhrase, pickConfirmationIndexes } from "../../src";
import { TEST_MNEMONIC } from "../helpers/fixtures";

describe("recovery phrase", () => {
  test("new phrases are 18 valid BIP-39 words with 192 bits of entropy", () => {
    const phrase = generatePhrase();
    expect(phrase.split(" ")).toHaveLength(NEW_PHRASE_WORDS);
    expect(isValidPhrase(phrase)).toBe(true);
    expect(Mnemonic.fromPhrase(phrase).entropy).toHaveLength(2 + 24 * 2); // 0x + 24 bytes
  });

  test("phrases are random", () => {
    const set = new Set(Array.from({ length: 20 }, generatePhrase));
    expect(set.size).toBe(20);
  });

  test("accepts 12-24 word phrases from other wallets on import", () => {
    expect(isValidPhrase(TEST_MNEMONIC)).toBe(true);
    expect(isValidPhrase(`  ${TEST_MNEMONIC.toUpperCase()}  `)).toBe(true);
  });

  test("rejects bad checksum, unknown words and wrong lengths", () => {
    expect(isValidPhrase(TEST_MNEMONIC.replace("junk", "test"))).toBe(false);
    expect(isValidPhrase(TEST_MNEMONIC.replace("junk", "notaword"))).toBe(false);
    expect(isValidPhrase("test test test")).toBe(false);
  });

  test("normalizes spacing and case", () => {
    expect(normalizePhrase("  Test   TEST\ttest ")).toBe("test test test");
  });

  test("picks distinct sorted confirmation positions", () => {
    for (let i = 0; i < 50; i++) {
      const idx = pickConfirmationIndexes(18, 4);
      expect(new Set(idx).size).toBe(4);
      expect(idx.every((n) => n >= 0 && n < 18)).toBe(true);
      expect([...idx].sort((a, b) => a - b)).toEqual(idx);
    }
  });
});
