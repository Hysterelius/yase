// RFC 4648 base32 (alphabet A-Z, 2-7).

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function encodeBase32(bytes: Uint8Array, opts: { pad?: boolean } = {}): string {
  let out = "";
  let bits = 0;
  let acc = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(acc >>> (bits - 5)) & 31]!;
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += ALPHABET[(acc << (5 - bits)) & 31]!;
  if (opts.pad) while (out.length % 8 !== 0) out += "=";
  return out;
}

/**
 * Strict decode: upper case only, optional trailing "=". Leftover bits must be zero.
 * Throws on any other character.
 */
export function decodeBase32(text: string): Uint8Array {
  const s = text.replace(/=+$/, "");
  const out = new Uint8Array(Math.floor((s.length * 5) / 8));
  let bits = 0;
  let acc = 0;
  let o = 0;
  for (const ch of s) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) throw new Error(`bad base32 character`);
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out[o++] = (acc >>> (bits - 8)) & 255;
      bits -= 8;
    }
    acc &= (1 << bits) - 1;
  }
  if (acc !== 0) throw new Error("non-zero trailing bits");
  return out;
}
