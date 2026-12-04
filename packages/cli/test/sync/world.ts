// A server, a vault and some devices, for sync tests.

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SyncEngine, allCommits, initVault, isSkipped, loadManifest,
  type SyncContext, type SyncOptions, type SyncResult, type Transport, type VaultConfig, type VaultKeys,
} from "@yase/core";
import { syncFileIds } from "@yase/core/test/helpers";
import { HttpTransport, admin, createServer, redeemInvite, type Server } from "@yase/server";
import { Fault, FaultFs, FaultState, MemFs, MemState, faultTransport } from "./mem";

export const FAST_KDF = { m: 8, t: 1, p: 1 } as const;
const BASE = "http://yase.test";

export interface Dev {
  name: string;
  fs: MemFs;
  state: MemState;
  transport: Transport;
}

export interface DevOpts {
  name?: string;
  caseInsensitive?: boolean;
  windowsNames?: boolean;
}

export class World {
  now = Date.UTC(2026, 10, 24, 12, 0, 0);
  devices: Dev[] = [];
  /** Every file version any device had when a sync started (keys: joined blob IDs). */
  versions = new Set<string>();
  private constructor(
    readonly server: Server,
    readonly vault: string,
    readonly clock: { t: number },
    readonly dir: string,
    readonly keys: VaultKeys,
    readonly config: VaultConfig,
  ) {}

  static async create(opts: { devices?: DevOpts[]; chunkSize?: number } = {}): Promise<World> {
    const shm = "/dev/shm";
    const dir = mkdtempSync(join(existsSync(shm) ? shm : tmpdir(), "yase-"));
    const clock = { t: Date.UTC(2026, 10, 24, 12, 0, 0) };
    const server = createServer({ dataDir: dir, clock: () => clock.t, log: false, rate: { perSec: 1e6, burst: 1e6 } });
    // A fixed vault ID and seeded key material make shard numbers, and so call counts, repeatable.
    const vault = "00112233445566778899aabbccddeeff";
    server.db.run("INSERT INTO vaults (id, name, created_at) VALUES (?,?,?)", [vault, "test", clock.t]);
    const w0 = { server, vault, clock, dir };
    const first = await connect(w0, "seed");
    const init = await initVault(first, { vaultId: vault, passphrase: "pw", random: seeded(1), kdf: FAST_KDF, chunkSize: opts.chunkSize ?? 8 * 1024 * 1024 });
    const w = new World(server, vault, clock, dir, init.keys, init.config);
    for (const d of opts.devices ?? [{}, {}]) await w.addDevice(d);
    return w;
  }

  async addDevice(o: DevOpts = {}): Promise<Dev> {
    const name = o.name ?? `dev${this.devices.length + 1}`;
    const t = await connect(this, name);
    const d: Dev = { name, fs: new MemFs(o.caseInsensitive ?? false, o.windowsNames ?? false), state: new MemState(), transport: t };
    this.devices.push(d);
    return d;
  }

  advance(ms = 60_000): void {
    this.now += ms;
    this.clock.t = this.now;
  }

  ctx(d: Dev, fault?: Fault, extra: Partial<SyncContext> = {}): SyncContext {
    return {
      fs: fault ? new FaultFs(d.fs, fault) : d.fs,
      transport: fault ? faultTransport(d.transport, fault) : d.transport,
      state: fault ? new FaultState(d.state, fault) : d.state,
      keys: this.keys,
      config: this.config,
      device: d.name,
      clock: () => this.now,
      sleep: async () => {},
      ...extra,
    };
  }

  /** Record what the device holds now, then sync. */
  async sync(d: Dev, opts: SyncOptions = {}, fault?: Fault, extra: Partial<SyncContext> = {}): Promise<SyncResult> {
    const seen = this.snapshot(d);
    const r = await new SyncEngine(this.ctx(d, fault, extra)).sync({ allowMassChange: true, ...opts });
    // Only a sync that finished guarantees what it saw. After a crash the user may overwrite a file before the next run.
    for (const k of seen) this.versions.add(k);
    return r;
  }

  snapshot(d: Dev): string[] {
    const out: string[] = [];
    for (const [p, f] of d.fs.files) {
      if (p.startsWith(".trash/") || isSkipped(p) || f.data.length === 0) continue;
      out.push(this.key(f.data));
    }
    return out;
  }

  /** The file's data blob IDs, joined: the same key a manifest entry gives. Worked out synchronously. */
  key(data: Uint8Array): string {
    return syncFileIds(this.keys.idKey, data, this.config.chunkSize);
  }

  /** Sync every device in turn until a whole round changes nothing. Returns the number of rounds. */
  async settle(max = 8): Promise<number> {
    for (let round = 1; round <= max; round++) {
      let quiet = true;
      for (const d of this.devices) {
        const r = await this.sync(d);
        if (r.commitId !== null || r.written || r.deleted) quiet = false;
        this.advance(1000);
      }
      if (quiet && round > 1) return round;
    }
    throw new Error(`devices did not settle in ${max} rounds`);
  }

  /** path to content key, for files that sync (no skip-list files, no trash). */
  visible(d: Dev): Map<string, string> {
    const out = new Map<string, string>();
    for (const [p, f] of d.fs.files) if (!isSkipped(p) && !p.startsWith(".trash/")) out.set(p.normalize("NFC"), this.key(f.data));
    return out;
  }

  /** Every content key in any commit. */
  async historyKeys(): Promise<Set<string>> {
    const t = this.devices[0]!.transport;
    const cache = new Map<string, Uint8Array>();
    const get = async (id: string) => cache.get(id) ?? (cache.set(id, await t.getBlob(id)), cache.get(id)!);
    const out = new Set<string>();
    for (const c of await allCommits(t)) {
      const m = await loadManifest(this.keys, c.rootId, get);
      for (const e of m.manifest.values()) out.add(e.b.join(","));
    }
    return out;
  }

  async head(): Promise<Map<string, { b: string[] }>> {
    const t = this.devices[0]!.transport;
    const h = await t.getHead();
    if (!h.rootId) return new Map();
    return (await loadManifest(this.keys, h.rootId, (id) => t.getBlob(id))).manifest;
  }

  close(): void {
    try {
      this.server.stop();
    } catch {}
    rmSync(this.dir, { recursive: true, force: true });
  }
}

async function connect(w: { server: Server; vault: string }, name: string): Promise<Transport> {
  const { invite } = admin.createInvite(w.server.ctx, w.vault, name, null);
  const fetcher = (u: string, i?: RequestInit) => w.server.fetch(new Request(u, i), "10.0.0.1");
  const r = await redeemInvite(BASE, invite, "test", "1.0", fetcher);
  return new HttpTransport(BASE, r.token, { platform: "test", version: "1.0", fetch: fetcher });
}

/** Deterministic bytes for key material (xorshift). Not for production. */
export function seeded(seed: number): (n: number) => Uint8Array {
  let x = seed * 2654435761 + 1;
  return (n) => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      x >>>= 0;
      out[i] = x & 255;
    }
    return out;
  };
}
