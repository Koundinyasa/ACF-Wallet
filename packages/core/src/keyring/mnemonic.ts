import { Mnemonic, randomBytes } from "ethers";

/** ACF Wallet creates 18-word phrases: 24 bytes = 192 bits of entropy + 6-bit checksum. */
export const NEW_PHRASE_WORDS = 18;
const ENTROPY_BYTES = 24;

/** Lengths accepted on import, so users can bring phrases from MetaMask, Trust, Ledger, etc. */
export const IMPORTABLE_WORD_COUNTS = [12, 15, 18, 21, 24] as const;

export function generatePhrase(): string {
  return Mnemonic.fromEntropy(randomBytes(ENTROPY_BYTES)).phrase;
}

export function normalizePhrase(phrase: string): string {
  return phrase.trim().toLowerCase().split(/\s+/).join(" ");
}

export function isValidPhrase(phrase: string): boolean {
  const normalized = normalizePhrase(phrase);
  const count = normalized.split(" ").length;
  if (!(IMPORTABLE_WORD_COUNTS as readonly number[]).includes(count)) return false;
  return Mnemonic.isValidMnemonic(normalized);
}

/** Picks distinct random positions (0-based) for the backup confirmation step. */
export function pickConfirmationIndexes(wordCount: number, howMany = 4): number[] {
  const picked = new Set<number>();
  const buf = new Uint32Array(1);
  while (picked.size < Math.min(howMany, wordCount)) {
    globalThis.crypto.getRandomValues(buf);
    picked.add((buf[0] as number) % wordCount);
  }
  return [...picked].sort((a, b) => a - b);
}
