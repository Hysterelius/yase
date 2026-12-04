// The plugin's Fs and StateStore under the real sync engine and server. Crash at every adapter
// call (a crashed write leaves a torn file), restart, and check the devices converge with no lost edit.

import { afterEach, expect, test } from "bun:test";
import { SyncEngine, allCommits, fsck, initVault, loadManifest, type Transport, type VaultConfig, type VaultKeys } from "@yase/core";
import { syncFileIds } from "@yase/core/test/helpers";
import { HttpTransport, redeemInvite } from "../../server/src/client";
import { AdapterStateStore, VaultFs } from "../src/fs";
import { AdapterFault, Crash, FakeAdapter } from "./fake-adapter";
import { BASE, FAST_KDF, startServer, type TestServer } from "./server";

const STATE = ".obsidian/plugins/yase/state";

interface Dev {
  name: string;
  a: FakeAdapter;
  t: Transport;
}

interface World {
  srv: TestServer;
  keys: VaultKeys;
  config: VaultConfig;
  devs: Dev[];
  now: number;
  /** Every file version a device held when a sync started. */
  versions: Set<string>;
}

const open: TestServer[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

async function connect(srv: TestServer, name: string): Promise<Transport> {
  const r = await redeemInvite(BASE, srv.invite(name), "test", "1.0", srv.fetch);
  return new HttpTransport(BASE, r.token, { platform: "test", version: "1.0", fetch: srv.fetch });
}

async function makeWorld(): Promise<World> {
  const srv = startServer();
  open.push(srv);
  const t0 = await connect(srv, "seed");
  const init = await initVault(t0, { vaultId: srv.vault, passphrase: "pw", kdf: FAST_KDF });
  const devs: Dev[] = [];
  for (const name of ["laptop", "phone"]) devs.push({ name, a: new FakeAdapter(), t: await connect(srv, name) });
  return { srv, keys: init.keys, config: init.config, devs, now: Date.UTC(2026, 10, 24, 12), versions: new Set() };
}

const key = (w: World, data: Uint8Array) => syncFileIds(w.keys.idKey, data, w.config.chunkSize);

async function sync(w: World, d: Dev, fault?: AdapterFault): Promise<void> {
  w.now += 60_000;
  const seen = [...d.a.files].filter(([p]) => !p.startsWith(".trash/") && !p.endsWith(".yase-tmp") && !p.startsWith(".obsidian/plugins/yase/")).map(([, f]) => key(w, f.data));
  d.a.fault = fault ?? null;
  try {
    const fs = new VaultFs(d.a, { caseInsensitive: true, windowsNames: false, hidden: [".obsidian/plugins/yase"], now: () => w.now });
    await new SyncEngine({
      fs, transport: d.t, state: new AdapterStateStore(d.a, STATE), keys: w.keys, config: w.config,
      device: d.name, clock: () => w.now, sleep: async () => {},
    }).sync({ allowMassChange: true });
    for (const k of seen) w.versions.add(k);
  } finally {
    d.a.fault = null;
  }
}

async function settle(w: World): Promise<void> {
  for (let i = 0; i < 4; i++) for (const d of w.devs) await sync(w, d);
}

async function verify(w: World, where: string): Promise<void> {
  const t = w.devs[0]!.t;
  const report = await fsck(t, w.keys);
  expect(report.missing, where).toEqual([]);
  expect(report.corrupt, where).toEqual([]);
  const views = w.devs.map((d) => d.a.visible());
  for (const v of views.slice(1)) expect(v, where).toEqual(views[0]!);
  for (const d of w.devs) {
    expect([...d.a.files.keys()].filter((p) => p === `${STATE}/pending.json`), where).toEqual([]);
  }
  // No lost edit: each version seen at a sync start is on a device (trash and conflict copies count) or in history.
  const have = new Set<string>();
  for (const d of w.devs) for (const f of d.a.files.values()) have.add(key(w, f.data));
  const cache = new Map<string, Uint8Array>();
  for (const c of await allCommits(t)) {
    const m = await loadManifest(w.keys, c.rootId, async (id) => cache.get(id) ?? (cache.set(id, await t.getBlob(id)), cache.get(id)!));
    for (const e of m.manifest.values()) have.add(e.b.join(","));
  }
  expect([...w.versions].filter((k) => k !== "" && !have.has(k)), where).toEqual([]);
}

/** Device 0 has a vault, syncs it; device 1 edits one note and adds one. The crash hits device 1's sync. */
async function scenario(w: World, crashAt: number | null): Promise<{ fault: AdapterFault; crashed: boolean }> {
  const [l, p] = w.devs as [Dev, Dev];
  l.a.put("Daily/2026-11-24.md", "# Today\n\n- one\n- two\n");
  l.a.put("Notes/Idea.md", "An idea.\n");
  l.a.put(".obsidian/app.json", '{"theme":"dark"}');
  l.a.put("img/pic.png", Uint8Array.from({ length: 3000 }, (_, i) => (i * 31) & 255));
  await sync(w, l);
  await sync(w, p);
  p.a.put("Daily/2026-11-24.md", "# Today\n\n- one\n- two\n- three from phone\n");
  p.a.put("Inbox.md", "new on phone\n");
  l.a.put("Notes/Idea.md", "An idea, edited on the laptop.\n");
  await sync(w, l);
  const fault = new AdapterFault(crashAt);
  try {
    await sync(w, p, fault);
    return { fault, crashed: false };
  } catch (e) {
    if (!(e instanceof Crash)) throw e;
    return { fault, crashed: true };
  }
}

test("crash at every adapter call during a sync, then converge with no lost edit", async () => {
  const count = await makeWorld();
  const base = await scenario(count, null);
  expect(base.crashed).toBe(false);
  await settle(count);
  await verify(count, "no crash");
  const calls = base.fault.count;
  expect(calls).toBeGreaterThan(20);
  for (let k = 0; k < calls; k++) {
    const w = await makeWorld();
    const r = await scenario(w, k);
    const where = `crash at adapter call ${k} (${r.fault.names[k]})`;
    expect(r.crashed, where).toBe(true);
    await settle(w);
    await verify(w, where);
    w.srv.close();
  }
  console.log(`plugin fault injection: ${calls} adapter calls, each crashed once`);
}, 120_000);
