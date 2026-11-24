// Small seeded PRNG (xoshiro128**). Only integer maths and exact IEEE operations,
// so the same seed gives the same output on any machine.

function splitmix32(state: { s: number }): number {
  state.s = (state.s + 0x9e3779b9) | 0;
  let z = state.s;
  z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
  z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
  return (z ^ (z >>> 16)) >>> 0;
}

/** Mix a seed with labels (strings or numbers) into one 32-bit seed. FNV-1a over the parts. */
export function mixSeed(seed: number, ...parts: (string | number)[]): number {
  let h = (0x811c9dc5 ^ seed) >>> 0;
  const eat = (b: number): void => {
    h = Math.imul(h ^ (b & 0xff), 0x01000193) >>> 0;
  };
  for (const p of parts) {
    if (typeof p === "number") {
      for (let i = 0; i < 4; i++) eat(p >>> (i * 8));
    } else {
      for (let i = 0; i < p.length; i++) {
        const c = p.charCodeAt(i);
        eat(c);
        eat(c >>> 8);
      }
    }
    eat(0xff);
  }
  return h >>> 0;
}

/** exp(x) with only +, * and /, so it is bit-identical everywhere (Math.exp is not promised to be). */
export function detExp(x: number): number {
  const r = x / 1024;
  let term = 1;
  let sum = 1;
  for (let i = 1; i < 14; i++) {
    term = (term * r) / i;
    sum += term;
  }
  for (let i = 0; i < 10; i++) sum *= sum;
  return sum;
}

export class Rng {
  private a: number;
  private b: number;
  private c: number;
  private d: number;

  constructor(seed: number) {
    const st = { s: seed | 0 };
    this.a = splitmix32(st);
    this.b = splitmix32(st);
    this.c = splitmix32(st);
    this.d = splitmix32(st) | 1;
  }

  /** Child generator for a labelled part of the vault. Independent of how much the parent drew. */
  static for(seed: number, ...parts: (string | number)[]): Rng {
    return new Rng(mixSeed(seed, ...parts));
  }

  /** Next unsigned 32-bit integer. */
  next(): number {
    const rotl = (x: number, k: number): number => (x << k) | (x >>> (32 - k));
    const result = Math.imul(rotl(Math.imul(this.b, 5), 7), 9) >>> 0;
    const t = this.b << 9;
    this.c ^= this.a;
    this.d ^= this.b;
    this.b ^= this.c;
    this.a ^= this.d;
    this.c ^= t;
    this.d = rotl(this.d, 11);
    return result;
  }

  /** Float in [0, 1). */
  float(): number {
    return this.next() / 4294967296;
  }

  /** Integer in [lo, hi] (inclusive). */
  int(lo: number, hi: number): number {
    return lo + Math.floor(this.float() * (hi - lo + 1));
  }

  chance(p: number): boolean {
    return this.float() < p;
  }

  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.float() * items.length)]!;
  }

  /** Roughly standard normal: sum of 12 uniforms minus 6. Arithmetic only. */
  normal(): number {
    let s = 0;
    for (let i = 0; i < 12; i++) s += this.float();
    return s - 6;
  }

  /** Lognormal with the given median and sigma. */
  lognormal(median: number, sigma: number): number {
    return median * detExp(sigma * this.normal());
  }

  /** Fill with random bytes (little-endian order, so identical on any CPU). */
  fill(out: Uint8Array): void {
    const n = out.length;
    let i = 0;
    for (; i + 4 <= n; i += 4) {
      const x = this.next();
      out[i] = x;
      out[i + 1] = x >>> 8;
      out[i + 2] = x >>> 16;
      out[i + 3] = x >>> 24;
    }
    if (i < n) {
      let x = this.next();
      for (; i < n; i++) {
        out[i] = x;
        x >>>= 8;
      }
    }
  }
}
