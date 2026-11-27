// A fetch over Obsidian's requestUrl. requestUrl skips CORS, which matters on mobile.

export interface RequestUrlParamLike {
  url: string;
  method?: string;
  contentType?: string;
  body?: string | ArrayBuffer;
  headers?: Record<string, string>;
  throw?: boolean;
}

export interface RequestUrlResponseLike {
  status: number;
  headers: Record<string, string>;
  arrayBuffer: ArrayBuffer;
}

export type RequestUrlLike = (p: RequestUrlParamLike) => Promise<RequestUrlResponseLike>;
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

async function bodyOf(body: BodyInit | null | undefined): Promise<string | ArrayBuffer | undefined> {
  if (body === null || body === undefined) return undefined;
  if (typeof body === "string") return body;
  if (body instanceof ArrayBuffer) return body;
  if (ArrayBuffer.isView(body)) return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer;
  return await new Response(body).arrayBuffer();
}

function headersOf(h: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!h) return out;
  new Headers(h).forEach((v, k) => (out[k] = v));
  return out;
}

const NO_BODY = new Set([101, 204, 205, 304]);

export function requestUrlFetch(requestUrl: RequestUrlLike): Fetch {
  return async (url, init = {}) => {
    const headers = headersOf(init.headers);
    const contentType = headers["content-type"];
    delete headers["content-type"];
    const p: RequestUrlParamLike = { url, method: init.method ?? "GET", headers, throw: false };
    const body = await bodyOf(init.body);
    if (body !== undefined) p.body = body;
    if (contentType) p.contentType = contentType;
    let r: RequestUrlResponseLike;
    try {
      r = await requestUrl(p);
    } catch (e) {
      // No answer at all (offline, DNS, TLS). Core retries errors marked transient.
      const err = new Error(`Could not reach ${new URL(url).host}: ${e instanceof Error ? e.message : String(e)}`) as Error & { transient: boolean };
      err.transient = true;
      throw err;
    }
    // Response refuses a body on some codes, and a status below 200.
    const status = r.status < 200 || r.status > 599 ? 502 : r.status;
    return new Response(NO_BODY.has(status) ? null : r.arrayBuffer, { status, headers: r.headers });
  };
}
