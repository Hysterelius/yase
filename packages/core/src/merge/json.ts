// Three-way merge of JSON documents by key. Arrays are atomic.

export interface JsonClash {
  /** Keys from the top of the document to the clashing value. */
  path: string[];
  local: unknown;
  remote: unknown;
}

export interface JsonMerge {
  clean: boolean;
  /** The merged document. On clashes, local's value stays. */
  text: string;
  clashes: JsonClash[];
  /** True when one of the three inputs was not valid JSON. */
  parseError?: boolean;
  /**
   * Set when the merge would have to re-serialise and a number literal would
   * not survive that unchanged (big integers, 1.0, 1e5, -0). Not clean, no clashes.
   */
  lossyNumbers?: boolean;
  /** Set when re-serialising could reorder keys (integer-like keys). Not clean, no clashes. */
  reorderedKeys?: boolean;
}

type Json = unknown;
type Obj = Record<string, Json>;

function isObj(v: Json): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const has = (o: Obj, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

function deepEq(a: Json, b: Json): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEq(a[i], b[i])) return false;
    return true;
  }
  if (isObj(a)) {
    if (!isObj(b)) return false;
    const ka = Object.keys(a);
    if (ka.length !== Object.keys(b).length) return false;
    for (const k of ka) if (!has(b, k) || !deepEq(a[k], b[k])) return false;
    return true;
  }
  return false;
}

/** Returns the merged value, or undefined for "absent". */
function mergeValue(b: Json, l: Json, r: Json, path: string[], clashes: JsonClash[]): Json {
  if (deepEq(l, r)) return l;
  if (deepEq(l, b)) return r;
  if (deepEq(r, b)) return l;
  if (isObj(l) && isObj(r)) {
    const bo: Obj = isObj(b) ? b : {};
    const out: Obj = Object.create(null) as Obj;
    const keys = Object.keys(l);
    for (const k of Object.keys(r)) if (!has(l, k)) keys.push(k);
    for (const k of keys) {
      const v = mergeValue(
        has(bo, k) ? bo[k] : undefined,
        has(l, k) ? l[k] : undefined,
        has(r, k) ? r[k] : undefined,
        [...path, k],
        clashes,
      );
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  if (l === undefined) return r;
  if (r === undefined) return l;
  clashes.push({ path, local: l, remote: r });
  return l;
}

function detectIndent(text: string): string | number | undefined {
  const t = text.replace(/\s+$/, "");
  if (!t.includes("\n")) return undefined;
  const m = /\n([ \t]+)\S/.exec(t);
  if (!m) return undefined;
  const ws = m[1]!;
  if (ws.startsWith("\t")) return "\t";
  return Math.min(ws.length, 10);
}

function serialise(value: Json, localText: string): string {
  const indent = detectIndent(localText);
  let s = JSON.stringify(value, null, indent) ?? "null";
  if (localText.includes("\r\n")) s = s.replace(/\n/g, "\r\n");
  const trail = /(\r?\n)\s*$/.exec(localText);
  if (trail && /\n$/.test(localText)) s += trail[1]!;
  return s;
}

const TOKEN = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

/** True if every number literal in the text survives parse then stringify unchanged. */
function numbersSurvive(text: string): boolean {
  for (const m of text.matchAll(TOKEN)) {
    const t = m[0];
    if (t.charCodeAt(0) !== 34 && String(Number(t)) !== t) return false;
  }
  return true;
}

const INDEX_KEY = /^(?:0|[1-9]\d{0,9})$/;

function hasIndexKeys(v: Json): boolean {
  if (Array.isArray(v)) return v.some(hasIndexKeys);
  if (isObj(v)) return Object.keys(v).some((k) => INDEX_KEY.test(k) || hasIndexKeys(v[k]));
  return false;
}

function parse(s: string): { ok: true; value: Json } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(s) as Json };
  } catch {
    return { ok: false };
  }
}

/** Pass `base` as "{}" when both sides added the file. */
export function mergeJson(base: string, local: string, remote: string): JsonMerge {
  const b = parse(base);
  const l = parse(local);
  const r = parse(remote);
  if (!b.ok || !l.ok || !r.ok) return { clean: false, text: local, clashes: [], parseError: true };
  if (local === remote) return { clean: true, text: local, clashes: [] };
  if (local === base) return { clean: true, text: remote, clashes: [] };
  if (remote === base) return { clean: true, text: local, clashes: [] };
  const clashes: JsonClash[] = [];
  const merged = mergeValue(b.value, l.value, r.value, [], clashes);
  if (deepEq(merged, l.value)) return { clean: clashes.length === 0, text: local, clashes };
  // From here the text is re-serialised. Refuse if that could change data.
  if (!numbersSurvive(base) || !numbersSurvive(local) || !numbersSurvive(remote))
    return { clean: false, text: local, clashes: [], lossyNumbers: true };
  if (hasIndexKeys(merged)) return { clean: false, text: local, clashes: [], reorderedKeys: true };
  return { clean: clashes.length === 0, text: serialise(merged, local), clashes };
}
