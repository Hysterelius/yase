// Tar baseline: the whole vault goes into one ustar tar, encrypted with
// AES-256-GCM, and uploaded as one object. Every sync does it all again.
//
// GCM can't stream, so the tar is cut into 16 MiB segments. Each segment is
// sealed on its own. The object is `u32 length || sealed segment` repeated.
// It is still one object on the server.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { syncedFiles } from "../vaultstore";
import { importKey, open, seal } from "./crypto";
import { emptyStats, type Baseline, type BaselineOptions, type BaselineStats } from "./types";
import { padFor, TAR_END, UntarParser, ustarHeader } from "./ustar";

export const SEGMENT = 16 * 1024 * 1024;
const OBJECT = "tar";

async function* tarPieces(vaultDir: string, stats: BaselineStats): AsyncGenerator<Uint8Array> {
  for (const path of syncedFiles(vaultDir)) {
    const data = readFileSync(join(vaultDir, path));
    stats.filesScanned++;
    stats.contentBytes += data.length;
    yield ustarHeader(path, data.length);
    yield data;
    yield new Uint8Array(padFor(data.length));
  }
  yield TAR_END;
}

async function* sealedSegments(pieces: AsyncGenerator<Uint8Array>, key: CryptoKey): AsyncGenerator<Uint8Array> {
  let seg = new Uint8Array(SEGMENT);
  let fill = 0;
  const flush = async (): Promise<Uint8Array> => {
    const sealed = await seal(key, seg.subarray(0, fill));
    const out = new Uint8Array(4 + sealed.length);
    new DataView(out.buffer).setUint32(0, sealed.length);
    out.set(sealed, 4);
    fill = 0;
    return out;
  };
  for await (const piece of pieces) {
    let o = 0;
    while (o < piece.length) {
      const n = Math.min(SEGMENT - fill, piece.length - o);
      seg.set(piece.subarray(o, o + n), fill);
      fill += n;
      o += n;
      if (fill === SEGMENT) yield await flush();
    }
  }
  if (fill > 0) yield await flush();
}

class ByteReader {
  private chunks: Uint8Array[] = [];
  private avail = 0;
  constructor(private readonly r: ReadableStreamDefaultReader<Uint8Array>) {}

  /** Exactly n bytes, or null at a clean end of stream. */
  async exact(n: number): Promise<Uint8Array | null> {
    while (this.avail < n) {
      const { done, value } = await this.r.read();
      if (done) {
        if (this.avail === 0) return null;
        throw new Error("object ended in the middle of a segment");
      }
      this.chunks.push(value);
      this.avail += value.length;
    }
    const out = new Uint8Array(n);
    let o = 0;
    while (o < n) {
      const c = this.chunks[0]!;
      const take = Math.min(c.length, n - o);
      out.set(c.subarray(0, take), o);
      o += take;
      if (take === c.length) this.chunks.shift();
      else this.chunks[0] = c.subarray(take);
    }
    this.avail -= n;
    return out;
  }
}

export function createTar(opts: BaselineOptions): Baseline {
  const base = opts.baseUrl.replace(/\/+$/, "");
  const keyP = importKey(opts.key);

  const upload = async (vaultDir: string): Promise<BaselineStats> => {
    const stats = emptyStats();
    const key = await keyP;
    const gen = sealedSegments(tarPieces(vaultDir, stats), key);
    const body = new ReadableStream<Uint8Array>({
      async pull(ctrl) {
        const { done, value } = await gen.next();
        if (done) ctrl.close();
        else ctrl.enqueue(value);
      },
    });
    const r = await fetch(`${base}/o/${OBJECT}`, {
      method: "PUT",
      body,
      // @ts-expect-error Bun accepts a stream body; the DOM types want `duplex`.
      duplex: "half",
    });
    if (!r.ok) throw new Error(`PUT ${OBJECT}: ${r.status}`);
    stats.filesUploaded = stats.filesScanned;
    return stats;
  };

  return {
    kind: "tar",
    upload,
    // A tar has no way to send only the changes. Every sync sends everything.
    sync: upload,
    async download(destDir) {
      const stats = emptyStats();
      const key = await keyP;
      const root = resolve(destDir);
      mkdirSync(root, { recursive: true });
      const r = await fetch(`${base}/o/${OBJECT}`);
      if (!r.ok || !r.body) throw new Error(`GET ${OBJECT}: ${r.status}`);
      const parser = new UntarParser((path, data) => {
        const full = resolve(root, path);
        if (!full.startsWith(root + sep)) throw new Error(`bad path in tar: ${path}`);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, data);
        stats.filesDownloaded++;
        stats.contentBytes += data.length;
      });
      const reader = new ByteReader(r.body.getReader());
      for (;;) {
        const lenBytes = await reader.exact(4);
        if (!lenBytes) break;
        const len = new DataView(lenBytes.buffer).getUint32(0);
        const sealed = await reader.exact(len);
        if (!sealed) throw new Error("object ended after a segment length");
        parser.push(await open(key, sealed));
      }
      if (!parser.finished) throw new Error("tar ended without an end marker");
      return stats;
    },
  };
}
