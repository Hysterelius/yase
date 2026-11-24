// Raw DEFLATE (RFC 1951) through the platform streams. Works in browsers, WebViews, Bun and Node.

async function pump(
  stream: { readable: ReadableStream<Uint8Array>; writable: WritableStream<BufferSource> },
  input: Uint8Array,
  maxBytes: number,
): Promise<Uint8Array> {
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reading = (async () => {
    for (;;) {
      const r = await reader.read();
      if (r.done) return;
      total += r.value.length;
      if (total > maxBytes) {
        await reader.cancel();
        throw new RangeError("decompressed data is too large");
      }
      chunks.push(r.value);
    }
  })();
  const writer = stream.writable.getWriter();
  const writing = (async () => {
    await writer.write(input as Uint8Array<ArrayBuffer>);
    await writer.close();
  })();
  // If reading fails, the write side may fail too. Report the read error.
  const results = await Promise.allSettled([reading, writing]);
  for (const r of results) if (r.status === "rejected") throw r.reason;
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

export function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  return pump(new CompressionStream("deflate-raw"), data, Number.MAX_SAFE_INTEGER);
}

/** `maxBytes` guards against decompression bombs. */
export function inflateRaw(data: Uint8Array, maxBytes = 1 << 30): Promise<Uint8Array> {
  return pump(new DecompressionStream("deflate-raw"), data, maxBytes);
}
