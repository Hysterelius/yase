// An in-memory stand-in for Obsidian's DataAdapter, with the same awkward rules:
// rename refuses to overwrite, writes need the folder to exist, list shows one level.
// `fault` crashes at a chosen call; a crashed writeBinary leaves a torn (half) file.

import type { AdapterLike } from "../src/fs";

export class Crash extends Error {
  constructor(m: string) {
    super(m);
    this.name = "Crash";
  }
}

export class AdapterFault {
  count = 0;
  names: string[] = [];
  dead = false;
  constructor(public crashAt: number | null = null) {}
  hit(name: string): boolean {
    if (this.dead) throw new Crash("dead");
    const i = this.count++;
    this.names.push(name);
    if (i === this.crashAt) {
      this.dead = true;
      return true;
    }
    return false;
  }
}

const parent = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

export class FakeAdapter implements AdapterLike {
  files = new Map<string, { data: Uint8Array; mtime: number }>();
  folders = new Set<string>();
  tick = 1_000_000;
  fault: AdapterFault | null = null;

  private check(name: string): void {
    if (this.fault?.hit(name)) throw new Crash(`crash at ${name}`);
  }
  private norm(p: string): string {
    return p.replace(/^\/+|\/+$/g, "");
  }
  private hasFolder(p: string): boolean {
    return p === "" || this.folders.has(p);
  }

  async list(path: string) {
    this.check("list");
    const dir = this.norm(path);
    if (!this.hasFolder(dir)) throw new Error(`ENOENT ${dir}`);
    const inDir = (p: string) => parent(p) === dir;
    return { files: [...this.files.keys()].filter(inDir), folders: [...this.folders].filter(inDir) };
  }
  async stat(path: string) {
    this.check("stat");
    const p = this.norm(path);
    const f = this.files.get(p);
    if (f) return { type: "file" as const, size: f.data.length, mtime: f.mtime, ctime: f.mtime };
    if (this.folders.has(p)) return { type: "folder" as const, size: 0, mtime: 0, ctime: 0 };
    return null;
  }
  async exists(path: string) {
    this.check("exists");
    const p = this.norm(path);
    return this.files.has(p) || this.folders.has(p);
  }
  async readBinary(path: string) {
    this.check("readBinary");
    const f = this.files.get(this.norm(path));
    if (!f) throw new Error(`ENOENT ${path}`);
    return f.data.slice().buffer as ArrayBuffer;
  }
  async read(path: string) {
    return new TextDecoder().decode(await this.readBinary(path));
  }
  async writeBinary(path: string, data: ArrayBuffer) {
    const p = this.norm(path);
    const crash = this.fault?.hit("writeBinary") ?? false;
    if (!this.hasFolder(parent(p))) throw new Error(`ENOENT ${parent(p)}`);
    if (this.folders.has(p)) throw new Error(`EISDIR ${p}`);
    const bytes = new Uint8Array(data);
    // A torn write: half the bytes land, then the app dies.
    this.files.set(p, { data: crash ? bytes.slice(0, bytes.length >> 1) : bytes.slice(), mtime: ++this.tick });
    if (crash) throw new Crash(`crash during writeBinary ${p}`);
  }
  async write(path: string, data: string) {
    await this.writeBinary(path, new TextEncoder().encode(data).buffer as ArrayBuffer);
  }
  async mkdir(path: string) {
    this.check("mkdir");
    const p = this.norm(path);
    if (this.files.has(p)) throw new Error(`EEXIST ${p}`);
    let cur = "";
    for (const part of p.split("/")) {
      cur = cur ? `${cur}/${part}` : part;
      if (this.files.has(cur)) throw new Error(`ENOTDIR ${cur}`);
      this.folders.add(cur);
    }
  }
  async rename(from: string, to: string) {
    this.check("rename");
    const a = this.norm(from);
    const b = this.norm(to);
    const f = this.files.get(a);
    if (!f) throw new Error(`ENOENT ${a}`);
    if (this.files.has(b) || this.folders.has(b)) throw new Error("Destination file already exists!");
    if (!this.hasFolder(parent(b))) throw new Error(`ENOENT ${parent(b)}`);
    this.files.delete(a);
    this.files.set(b, f);
  }
  async remove(path: string) {
    this.check("remove");
    const p = this.norm(path);
    if (!this.files.delete(p)) throw new Error(`ENOENT ${p}`);
  }
  async rmdir(path: string, recursive: boolean) {
    this.check("rmdir");
    const p = this.norm(path);
    const inside = [...this.files.keys(), ...this.folders].filter((x) => x.startsWith(p + "/"));
    if (inside.length && !recursive) throw new Error(`ENOTEMPTY ${p}`);
    for (const x of inside) (this.files.delete(x), this.folders.delete(x));
    this.folders.delete(p);
  }

  // ----- test helpers: the user editing files -----
  put(path: string, content: string | Uint8Array): void {
    const p = this.norm(path);
    let cur = "";
    const parts = p.split("/");
    for (const part of parts.slice(0, -1)) {
      cur = cur ? `${cur}/${part}` : part;
      this.folders.add(cur);
    }
    this.files.set(p, { data: typeof content === "string" ? new TextEncoder().encode(content) : content.slice(), mtime: ++this.tick });
  }
  text(path: string): string {
    const f = this.files.get(path);
    if (!f) throw new Error(`no file ${path}`);
    return new TextDecoder().decode(f.data);
  }
  /** Synced files as path to text, leaving out trash, temp files and the plugin folder. */
  visible(prefixToHide = ".obsidian/plugins/yase/"): Map<string, string> {
    const out = new Map<string, string>();
    for (const [p, f] of this.files) {
      if (p.startsWith(".trash/") || p.endsWith(".yase-tmp") || p.startsWith(prefixToHide)) continue;
      out.set(p, new TextDecoder().decode(f.data));
    }
    return out;
  }
}
