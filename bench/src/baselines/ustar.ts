// A minimal ustar writer and reader. Regular files only. Names longer than 100
// bytes use the prefix field (up to 155 more bytes). Modes and times are fixed,
// so the same vault always gives the same tar.

const enc = new TextEncoder();
const dec = new TextDecoder();
const BLOCK = 512;

function octal(buf: Uint8Array, offset: number, len: number, value: number): void {
  const s = value.toString(8).padStart(len - 1, "0");
  if (s.length > len - 1) throw new Error("value too large for ustar field");
  buf.set(enc.encode(s), offset);
  buf[offset + len - 1] = 0;
}

export function ustarHeader(path: string, size: number): Uint8Array {
  const h = new Uint8Array(BLOCK);
  const name = enc.encode(path);
  let nameBytes = name;
  let prefixBytes = new Uint8Array(0);
  if (name.length > 100) {
    // Split at a `/` so the prefix fits in 155 bytes and the rest in 100.
    let at = -1;
    for (let i = name.length - 1; i > 0; i--) {
      if (name[i] === 0x2f && i <= 155 && name.length - i - 1 <= 100) {
        at = i;
        break;
      }
    }
    if (at === -1) throw new Error(`path too long for ustar: ${path}`);
    prefixBytes = name.subarray(0, at);
    nameBytes = name.subarray(at + 1);
  }
  h.set(nameBytes, 0);
  octal(h, 100, 8, 0o644);
  octal(h, 108, 8, 0);
  octal(h, 116, 8, 0);
  octal(h, 124, 12, size);
  octal(h, 136, 12, 0);
  h.fill(0x20, 148, 156); // checksum counts as spaces
  h[156] = 0x30; // '0' regular file
  h.set(enc.encode("ustar"), 257);
  h[262] = 0;
  h.set(enc.encode("00"), 263);
  h.set(prefixBytes, 345);
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += h[i]!;
  h.set(enc.encode(sum.toString(8).padStart(6, "0")), 148);
  h[154] = 0;
  h[155] = 0x20;
  return h;
}

export const TAR_END = new Uint8Array(BLOCK * 2);

export function padFor(size: number): number {
  return (BLOCK - (size % BLOCK)) % BLOCK;
}

/** Whole tar in memory. For tests and small inputs. */
export function tarBytes(files: { path: string; data: Uint8Array }[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const f of files) parts.push(ustarHeader(f.path, f.data.length), f.data, new Uint8Array(padFor(f.data.length)));
  parts.push(TAR_END);
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Incremental reader. Feed chunks in order; `onFile` fires when a file is complete. */
export class UntarParser {
  private state: "header" | "body" | "pad" | "end" = "header";
  private head = new Uint8Array(BLOCK);
  private headFill = 0;
  private body = new Uint8Array(0);
  private bodyFill = 0;
  private padLeft = 0;
  private path = "";

  constructor(private readonly onFile: (path: string, data: Uint8Array) => void) {}

  push(chunk: Uint8Array): void {
    let i = 0;
    while (i < chunk.length && this.state !== "end") {
      if (this.state === "header") {
        const n = Math.min(BLOCK - this.headFill, chunk.length - i);
        this.head.set(chunk.subarray(i, i + n), this.headFill);
        this.headFill += n;
        i += n;
        if (this.headFill === BLOCK) this.finishHeader();
      } else if (this.state === "body") {
        const n = Math.min(this.body.length - this.bodyFill, chunk.length - i);
        this.body.set(chunk.subarray(i, i + n), this.bodyFill);
        this.bodyFill += n;
        i += n;
        if (this.bodyFill === this.body.length) {
          this.onFile(this.path, this.body);
          this.body = new Uint8Array(0);
          this.state = this.padLeft > 0 ? "pad" : "header";
        }
      } else {
        const n = Math.min(this.padLeft, chunk.length - i);
        this.padLeft -= n;
        i += n;
        if (this.padLeft === 0) this.state = "header";
      }
    }
  }

  private finishHeader(): void {
    this.headFill = 0;
    const h = this.head;
    if (h.every((b) => b === 0)) {
      this.state = "end";
      return;
    }
    const field = (o: number, l: number): string => {
      let e = o;
      while (e < o + l && h[e] !== 0) e++;
      return dec.decode(h.subarray(o, e));
    };
    const size = parseInt(field(124, 12).trim() || "0", 8);
    const prefix = field(345, 155);
    this.path = prefix ? `${prefix}/${field(0, 100)}` : field(0, 100);
    this.body = new Uint8Array(size);
    this.bodyFill = 0;
    this.padLeft = padFor(size);
    if (size === 0) {
      this.onFile(this.path, this.body);
      this.state = "header";
    } else this.state = "body";
  }

  get finished(): boolean {
    return this.state === "end";
  }
}
