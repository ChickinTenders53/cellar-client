/**
 * Bytes to BIP-39 English words and back, 11 bits per word, most significant bit first (key-model §3.2,
 * PRI-669). Pure: no crypto here. Safety codes use 8 words (88 bits); recovery codes use 12 words
 * (128 bits of entropy plus a 4-bit checksum, checked by the caller).
 */
import { BIP39_ENGLISH_TEXT } from "./bip39-english.ts";

export const WORDLIST: readonly string[] = Object.freeze(BIP39_ENGLISH_TEXT.split("\n").slice(0, -1));

const INDEX: ReadonlyMap<string, number> = new Map(WORDLIST.map((w, i) => [w, i]));
// Every English word is unique in its first four letters, so a four-letter prefix names one word.
const BY_PREFIX: ReadonlyMap<string, number> = new Map(WORDLIST.map((w, i) => [w.slice(0, 4), i]));

/** The first `count` 11-bit groups of `bytes`, as words. */
export function bitsToWords(bytes: Uint8Array, count: number): string[] {
  if (bytes.length * 8 < count * 11) throw new RangeError("not enough bits");
  const words: string[] = [];
  for (let w = 0; w < count; w++) {
    let index = 0;
    for (let b = 0; b < 11; b++) {
      const bit = w * 11 + b;
      index = (index << 1) | ((bytes[bit >> 3]! >> (7 - (bit & 7))) & 1);
    }
    words.push(WORDLIST[index]!);
  }
  return words;
}

/** The inverse of bitsToWords: word indices packed into `byteLength` bytes, trailing bits zero. */
export function indicesToBits(indices: readonly number[], byteLength: number): Uint8Array {
  const out = new Uint8Array(byteLength);
  indices.forEach((index, w) => {
    for (let b = 0; b < 11; b++) {
      if ((index >> (10 - b)) & 1) {
        const bit = w * 11 + b;
        out[bit >> 3]! |= 0x80 >> (bit & 7);
      }
    }
  });
  return out;
}

/** The index of an exact word, or undefined. */
export function wordIndex(word: string): number | undefined {
  return INDEX.get(word);
}

/**
 * The index of a word the user typed: case-insensitive, either the whole word or any prefix of it at
 * least four letters long. Undefined when it names no word.
 */
export function typedWordIndex(token: string): number | undefined {
  const t = token.toLowerCase();
  const exact = INDEX.get(t);
  if (exact !== undefined || t.length < 4) return exact;
  const i = BY_PREFIX.get(t.slice(0, 4));
  return i !== undefined && WORDLIST[i]!.startsWith(t) ? i : undefined;
}
