// In-memory Fs and StateStore, plus fault-injection wrappers. Test code only.

import { FsError, caseKey, windowsNameProblem, type FileStat, type Fs, type StateName, type StateStore, type Transport, type VaultPath } from "@yase/core";

const enc = new TextEncoder();
const dec = new TextDecoder();

export class MemFs implements Fs {
  files = new Map<string, { data: Uint8Array; mtime: number }>();
  /** Every write gets a new mtime, so mtime never repeats. */
  tick = 1_000;
  constructor(
    readonly caseInsensitive = false,
    readonly windowsNames = false,
  ) {}

  private find(path: string): string | undefined {
    if (this.files.has(path)) return path;
    if (!this.caseInsensitive) return undefined;
    const k = caseKey(path);
    for (const p of this.files.keys()) if (caseKey(p) === k) return p;
    return undefined;
  }
  private eq(a: string, b: string): boolean {
    return this.caseInsensitive ? caseKey(a) === caseKey(b) : a === b;
  }

  async list(): Promise<VaultPath[]> {
    return [...this.files.keys()].sort();
  }
  async stat(path: string): Promise<FileStat | null> {
    const k = this.find(path);
    if (k === undefined) return null;
    const f = this.files.get(k)!;
    return { size: f.data.length, mtime: f.mtime };
  }
  async read(path: string): Promise<Uint8Array> {
    const k = this.find(path);
    if (k === undefined) throw new Error(`ENOENT ${path}`);
    return this.files.get(k)!.data.slice();
  }
  private check(path: string): void {
    if (this.windowsNames && windowsNameProblem(path)) throw new FsError(`bad name ${path}`);
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const anc = parts.slice(0, i).join("/");
      for (const k of this.files.keys()) if (this.eq(k, anc)) throw new FsError(`${anc} is a file`);
    }
    for (const k of this.files.keys()) {
      const kp = k.split("/").slice(0, parts.length);
      if (k.split("/").length > parts.length && this.eq(kp.join("/"), path)) throw new FsError(`${path} is a folder`);
    }
  }
  async write(path: string, data: Uint8Array): Promise<void> {
    const k = this.find(path);
    if (k === undefined) this.check(path);
    this.files.set(k ?? path, { data: data.slice(), mtime: ++this.tick });
  }
  async rename(from: string, to: string): Promise<void> {
    const k = this.find(from);
    if (k === undefined) throw new Error(`ENOENT ${from}`);
    const f = this.files.get(k)!;
    this.files.delete(k);
    const t = this.find(to);
    if (t !== undefined) this.files.delete(t);
    this.files.set(to, f);
  }
  async remove(path: string): Promise<void> {
    const k = this.find(path);
    if (k !== undefined) this.files.delete(k);
  }

  // ----- test conveniences (the "user" editing files) -----
  put(path: string, content: string | Uint8Array): void {
    const data = typeof content === "string" ? enc.encode(content) : content;
    const k = this.find(path) ?? path;
    this.files.set(k, { data: data.slice(), mtime: ++this.tick });
  }
  text(path: string): string {
    const k = this.find(path);
    if (k === undefined) throw new Error(`no file ${path}`);
    return dec.decode(this.files.get(k)!.data);
  }
  has(path: string): boolean {
    return this.find(path) !== undefined;
  }
  del(path: string): void {
    const k = this.find(path);
    if (k !== undefined) this.files.delete(k);
  }
  mv(from: string, to: string): void {
    const k = this.find(from);
    if (k === undefined) throw new Error(`no file ${from}`);
    const f = this.files.get(k)!;
    this.files.delete(k);
    this.files.set(to, { data: f.data, mtime: ++this.tick });
  }
  names(prefix = ""): string[] {
    return [...this.files.keys()].filter((p) => p.startsWith(prefix)).sort();
  }
}

export class MemState implements StateStore {
  docs = new Map<string, string>();
  async read(name: StateName): Promise<unknown | null> {
    const s = this.docs.get(name);
    return s === undefined ? null : JSON.parse(s);
  }
  async write(name: StateName, value: unknown): Promise<void> {
    this.docs.set(name, JSON.stringify(value));
  }
  async delete(name: StateName): Promise<void> {
    this.docs.delete(name);
  }
}

// ---------- Fault injection ----------

export class CrashError extends Error {
  constructor(msg = "crash") {
    super(msg);
    this.name = "CrashError";
  }
}

export interface Boundary {
  name: string;
  /** A Transport call that changes server state: a crash can come before or after the server acted. */
  mutating: boolean;
}

/** One device run. Counts every Fs, StateStore and Transport call. Crashes at call number `crashAt`. */
export class Fault {
  count = 0;
  dead = false;
  boundaries: Boundary[] = [];
  constructor(
    public crashAt: number | null = null,
    public after = false,
  ) {}

  async call<T>(name: string, mutating: boolean, fn: () => Promise<T>): Promise<T> {
    if (this.dead) throw new CrashError("dead");
    const i = this.count++;
    this.boundaries.push({ name, mutating });
    if (i === this.crashAt && !this.after) {
      this.dead = true;
      throw new CrashError(`before ${name} #${i}`);
    }
    const r = await fn();
    if (i === this.crashAt && this.after) {
      this.dead = true;
      throw new CrashError(`after ${name} #${i}`);
    }
    return r;
  }
}

export class FaultFs implements Fs {
  constructor(private inner: Fs, private f: Fault) {}
  get caseInsensitive() {
    return this.inner.caseInsensitive;
  }
  get windowsNames() {
    return this.inner.windowsNames;
  }
  list() {
    return this.f.call("fs.list", false, () => this.inner.list());
  }
  stat(p: string) {
    return this.f.call("fs.stat", false, () => this.inner.stat(p));
  }
  read(p: string) {
    return this.f.call("fs.read", false, () => this.inner.read(p));
  }
  write(p: string, d: Uint8Array) {
    return this.f.call("fs.write", false, () => this.inner.write(p, d));
  }
  rename(a: string, b: string) {
    return this.f.call("fs.rename", false, () => this.inner.rename(a, b));
  }
  remove(p: string) {
    return this.f.call("fs.remove", false, () => this.inner.remove(p));
  }
}

export class FaultState implements StateStore {
  constructor(private inner: StateStore, private f: Fault) {}
  read(n: StateName) {
    return this.f.call("state.read", false, () => this.inner.read(n));
  }
  write(n: StateName, v: unknown) {
    return this.f.call("state.write", false, () => this.inner.write(n, v));
  }
  delete(n: StateName) {
    return this.f.call("state.delete", false, () => this.inner.delete(n));
  }
}

export function faultTransport(inner: Transport, f: Fault): Transport {
  const m = <A extends unknown[], R>(name: string, mutating: boolean, fn: (...a: A) => Promise<R>) =>
    (...a: A) => f.call(`t.${name}`, mutating, () => fn(...a));
  return {
    getConfig: m("getConfig", false, () => inner.getConfig()),
    putConfig: m("putConfig", true, (v, c) => inner.putConfig(v, c)),
    getHead: m("getHead", false, () => inner.getHead()),
    missingBlobs: m("missingBlobs", false, (ids) => inner.missingBlobs(ids)),
    putBlob: m("putBlob", true, (id, d) => inner.putBlob(id, d)),
    getBlob: m("getBlob", false, (id) => inner.getBlob(id)),
    commit: m("commit", true, (e, c, r) => inner.commit(e, c, r)),
    log: m("log", false, (o) => inner.log(o)),
    ack: m("ack", true, (c) => inner.ack(c)),
    status: m("status", false, () => inner.status()),
    devices: m("devices", false, () => inner.devices()),
    createInvite: m("createInvite", true, (n) => inner.createInvite(n)),
  };
}
