import { TransportError } from "../types";

/** Map with a limit on parallel calls. After the first failure no new item starts. */
export async function pmap<T, R>(items: readonly T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (!failed) {
      const i = next++;
      if (i >= items.length) return;
      try {
        out[i] = await fn(items[i]!, i);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  });
  await Promise.all(workers);
  return out;
}

/** Network trouble worth a retry: a failed fetch, a 5xx, 408 or 429, or an error marked `transient`. */
export function isTransient(e: unknown): boolean {
  if (e instanceof TransportError) return e.status >= 500 || e.status === 429 || e.status === 408;
  if (e instanceof TypeError) return true;
  return typeof e === "object" && e !== null && (e as { transient?: unknown }).transient === true;
}

export const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function withRetry<T>(fn: () => Promise<T>, sleep: (ms: number) => Promise<void>, tries = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries || !isTransient(e)) throw e;
      await sleep(250 * 4 ** (i - 1));
    }
  }
}

export function sameIds(a: readonly string[] | null | undefined, b: readonly string[] | null | undefined): boolean {
  if (a == null || b == null) return a == b;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Local date as YYYY-MM-DD. */
export function dateStamp(d: Date): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getFullYear(), 4)}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
