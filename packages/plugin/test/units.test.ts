import { afterEach, describe, expect, test } from "bun:test";
import { MassChangeError, TransportError, conflictName, isConflictCopy, toHex, type Transport } from "@yase/core";
import { HttpTransport } from "../../server/src/client";
import { ConflictTracker, parseConflict, resolveConflict } from "../src/conflicts";
import { RecordingFs, SyncController, WEEK_MS, describeError, type PluginState, type Status } from "../src/controller";
import { VaultFs } from "../src/fs";
import { requestUrlFetch, type RequestUrlLike } from "../src/http";
import { MARK_OTHER, MARK_THIS, hasMarkers, mergeDraft, sideBySide } from "../src/merge-draft";
import { qrSvg } from "../src/qr";
import { Scheduler, type Timers, type Trigger } from "../src/scheduler";
import { KeyStore, secretId, unlock, type SecretStoreLike } from "../src/secrets";
import { DEFAULT_SETTINGS, cleanSettings, isConfigured, serverUrlProblem } from "../src/settings";
import { deviceNameOf, makeTransport, openOrCreate, parseSetupParams, redeem, setupLink } from "../src/setup";
import { FakeAdapter } from "./fake-adapter";
import { BASE, FAST_KDF, startServer, type TestServer } from "./server";

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});
const srv = () => {
  const s = startServer();
  servers.push(s);
  return s;
};

class MemSecrets implements SecretStoreLike {
  m = new Map<string, string>();
  getSecret(id: string) {
    return this.m.get(id) ?? null;
  }
  setSecret(id: string, v: string) {
    if (!/^[a-z0-9-]+$/.test(id)) throw new Error("bad id");
    this.m.set(id, v);
  }
}

// ---------- requestUrl shim ----------

describe("requestUrl fetch shim", () => {
  test("drives the real transport: config 404, binary blobs, JSON, conflicts", async () => {
    const s = srv();
    const fetch = requestUrlFetch(s.requestUrl);
    const r = await redeem(BASE, s.invite(), { platform: "obsidian-test", version: "0.1.0", fetch });
    const t = new HttpTransport(BASE, r.token, { platform: "obsidian-test", version: "0.1.0", fetch });
    expect(await t.getConfig()).toBeNull();
    expect(await t.getHead()).toEqual({ commitId: null, rootId: null });
    const res = await fetch(`${BASE}/v1/blobs/${"0".repeat(64)}`, { headers: { authorization: `Bearer ${r.token}` } });
    expect(res.status).toBe(404);
    await expect(t.getBlob("0".repeat(64))).rejects.toBeInstanceOf(TransportError);
  });

  test("sends bodies and headers through, maps content type", async () => {
    let seen: Parameters<RequestUrlLike>[0] | null = null;
    const fetch = requestUrlFetch(async (p) => {
      seen = p;
      return { status: 201, headers: { "x-a": "1" }, arrayBuffer: new TextEncoder().encode("ok").buffer as ArrayBuffer };
    });
    const res = await fetch("https://h/x", { method: "PUT", headers: { "content-type": "application/octet-stream", authorization: "Bearer t" }, body: new Uint8Array([1, 2, 3]) });
    expect(res.status).toBe(201);
    expect(await res.text()).toBe("ok");
    expect(res.headers.get("x-a")).toBe("1");
    expect(seen!.contentType).toBe("application/octet-stream");
    expect(seen!.headers).toEqual({ authorization: "Bearer t" });
    expect(new Uint8Array(seen!.body as ArrayBuffer)).toEqual(new Uint8Array([1, 2, 3]));
    expect(seen!.throw).toBe(false);
  });

  test("no answer at all is a transient error, 204 has no body", async () => {
    const down = requestUrlFetch(async () => {
      throw new Error("net::ERR_INTERNET_DISCONNECTED");
    });
    const e = await down("https://h/x").catch((x) => x);
    expect(e.transient).toBe(true);
    expect(describeError(e).kind).toBe("offline");
    const empty = requestUrlFetch(async () => ({ status: 204, headers: {}, arrayBuffer: new ArrayBuffer(0) }));
    expect((await empty("https://h/x")).status).toBe(204);
  });
});

// ---------- scheduler ----------

class FakeTimers implements Timers {
  now = 0;
  private next = 1;
  jobs = new Map<number, { at: number; fn: () => void; every: number | null }>();
  setTimeout(fn: () => void, ms: number) {
    const id = this.next++;
    this.jobs.set(id, { at: this.now + ms, fn, every: null });
    return id;
  }
  clearTimeout(h: unknown) {
    this.jobs.delete(h as number);
  }
  setInterval(fn: () => void, ms: number) {
    const id = this.next++;
    this.jobs.set(id, { at: this.now + ms, fn, every: ms });
    return id;
  }
  clearInterval(h: unknown) {
    this.jobs.delete(h as number);
  }
  async advance(ms: number) {
    const end = this.now + ms;
    for (;;) {
      const due = [...this.jobs].filter(([, j]) => j.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, j] = due;
      this.now = j.at;
      if (j.every) j.at += j.every;
      else this.jobs.delete(id);
      j.fn();
      await Promise.resolve();
    }
    this.now = end;
    for (let i = 0; i < 5; i++) await Promise.resolve();
  }
}

describe("scheduler", () => {
  test("edits are debounced 5 s, the interval fires, 0 turns it off", async () => {
    const timers = new FakeTimers();
    const runs: Trigger[] = [];
    const s = new Scheduler(async (t) => void runs.push(t), timers);
    s.edited();
    await timers.advance(3000);
    s.edited();
    await timers.advance(4999);
    expect(runs).toEqual([]);
    await timers.advance(1);
    expect(runs).toEqual(["edit"]);
    s.setInterval(5);
    await timers.advance(5 * 60_000 * 2);
    expect(runs).toEqual(["edit", "interval", "interval"]);
    s.setInterval(0);
    await timers.advance(60 * 60_000);
    expect(runs.length).toBe(3);
  });

  test("one sync at a time, a trigger during a sync queues one more run", async () => {
    const timers = new FakeTimers();
    let release: () => void = () => {};
    let active = 0;
    let most = 0;
    const runs: Trigger[] = [];
    const s = new Scheduler(async (t) => {
      active++;
      most = Math.max(most, active);
      runs.push(t);
      if (runs.length === 1) await new Promise<void>((r) => (release = r));
      active--;
    }, timers);
    const first = s.trigger("open");
    const a = s.trigger("manual");
    const b = s.trigger("interval");
    expect(s.busy).toBe(true);
    release();
    await Promise.all([first, a, b]);
    expect(runs).toEqual(["open", "manual"]);
    expect(most).toBe(1);
    expect(s.busy).toBe(false);
  });

  test("a manual sync takes over a waiting edit; errors do not stop it; stop clears timers", async () => {
    const timers = new FakeTimers();
    const runs: Trigger[] = [];
    const s = new Scheduler(async (t) => {
      runs.push(t);
      throw new Error("boom");
    }, timers);
    s.edited();
    await s.trigger("manual");
    await timers.advance(10_000);
    expect(runs).toEqual(["manual"]);
    s.setInterval(1);
    await s.stop();
    await timers.advance(10 * 60_000);
    s.edited();
    await s.trigger("manual");
    expect(runs).toEqual(["manual"]);
    expect(timers.jobs.size).toBe(0);
  });
});

// ---------- settings and keys ----------

describe("settings and keys", () => {
  test("cleanSettings keeps only the three stored values", () => {
    const raw = { serverUrl: " https://s.example/ ", deviceToken: "tok", intervalMinutes: "10", passphrase: "secret", masterKey: "ab".repeat(32), extra: 1 };
    const s = cleanSettings(raw);
    expect(s).toEqual({ serverUrl: "https://s.example", deviceToken: "tok", intervalMinutes: 10 });
    expect(Object.keys(s).sort()).toEqual(["deviceToken", "intervalMinutes", "serverUrl"]);
    expect(cleanSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(cleanSettings({ intervalMinutes: -3 }).intervalMinutes).toBe(5);
    expect(cleanSettings({ intervalMinutes: 0 }).intervalMinutes).toBe(0);
    expect(isConfigured(s)).toBe(true);
    expect(serverUrlProblem("ftp://x")).not.toBeNull();
    expect(serverUrlProblem("nonsense")).not.toBeNull();
  });

  test("setup from an invite, then unlock from secret storage; data.json never sees a key", async () => {
    const s = srv();
    const fetch = requestUrlFetch(s.requestUrl);
    const c = { platform: "obsidian-test", version: "0.1.0", fetch };
    const secrets = new MemSecrets();
    const keys = new KeyStore(secrets);
    const r = await redeem(BASE, s.invite("ipad"), c);
    const t = makeTransport(BASE, r.token, c);
    // The fast KDF is only reachable through initVault directly, so create the vault the same way the plugin does, with test settings.
    const { initVault } = await import("@yase/core");
    const made = await initVault(t, { vaultId: r.vaultId, passphrase: "correct horse", kdf: FAST_KDF });
    keys.set(made.config.vaultId, made.keys.masterKey);
    expect(secrets.m.get(secretId(r.vaultId))).toBe(toHex(made.keys.masterKey));
    expect(await deviceNameOf(t, r.deviceId, "fallback")).toBe("ipad");

    const asked: (string | null)[] = [];
    const u = await unlock(t, keys, async (p) => (asked.push(p), null));
    expect(u?.config.vaultId).toBe(r.vaultId);
    expect(asked).toEqual([]); // no prompt: the key came from secret storage

    // A second device: wrong passphrase, then the right one.
    const r2 = await redeem(BASE, s.invite("phone"), c);
    const t2 = makeTransport(BASE, r2.token, c);
    const keys2 = new KeyStore(null); // no secret storage: memory only
    const answers = ["wrong", "correct horse"];
    const problems: (string | null)[] = [];
    const o = await openOrCreate(t2, r2.vaultId, keys2, { newPassphrase: async () => null, passphrase: async (p) => (problems.push(p), answers.shift() ?? null) });
    expect(o?.created).toBe(false);
    expect(o?.keySaved).toBe(false);
    expect(problems).toEqual([null, "Wrong passphrase. Try again."]);

    const data = cleanSettings({ serverUrl: BASE, deviceToken: r.token, intervalMinutes: 5, ...{ passphrase: "correct horse" } });
    const json = JSON.stringify(data);
    expect(json).not.toContain(toHex(made.keys.masterKey));
    expect(json).not.toContain("correct horse");
  });

  test("a stale key in secret storage is dropped and the passphrase asked", async () => {
    const s = srv();
    const fetch = requestUrlFetch(s.requestUrl);
    const r = await redeem(BASE, s.invite(), { platform: "t", version: "1", fetch });
    const t = new HttpTransport(BASE, r.token, { platform: "t", version: "1", fetch });
    const { initVault } = await import("@yase/core");
    await initVault(t, { vaultId: r.vaultId, passphrase: "pw", kdf: FAST_KDF });
    const secrets = new MemSecrets();
    secrets.setSecret(secretId(r.vaultId), "11".repeat(32));
    let asks = 0;
    const u = await unlock(t, new KeyStore(secrets), async () => (asks++, "pw"));
    expect(asks).toBe(1);
    expect(u).not.toBeNull();
    expect(secrets.m.get(secretId(r.vaultId))).toBe(toHex(u!.keys.masterKey));
  });

  test("setup links round trip and bad ones are refused", () => {
    const link = setupLink("https://s.example", "ab".repeat(16));
    expect(link).toBe(`obsidian://yase-setup?server=https%3A%2F%2Fs.example&invite=${"ab".repeat(16)}`);
    const q = new URL(link.replace("obsidian://yase-setup", "https://x/"));
    expect(parseSetupParams({ server: q.searchParams.get("server") ?? undefined, invite: q.searchParams.get("invite") ?? undefined })).toEqual({ server: "https://s.example", invite: "ab".repeat(16) });
    expect(parseSetupParams({ server: "javascript:alert(1)", invite: "ab".repeat(16) })).toBeNull();
    expect(parseSetupParams({ server: "https://s", invite: "short" })).toBeNull();
    expect(qrSvg(link)).toStartWith("<svg");
  });
});

// ---------- conflicts ----------

describe("conflicts", () => {
  const fs = (a: FakeAdapter) => new VaultFs(a, { caseInsensitive: false, windowsNames: false });

  test("parse what core names", () => {
    for (const p of ["Note.md", "dir/sub/My note.md", ".obsidian/app.json", "README", "a.b.c.txt"]) {
      const c = conflictName(p, { date: new Date(2026, 10, 24, 15, 30), device: "ipad" });
      expect(isConflictCopy(c)).toBe(true);
      expect(parseConflict(c)).toEqual({ copy: c, original: p, stamp: "2026-11-24 1530", device: "ipad" });
    }
    const second = conflictName("Note.md", { date: new Date(2026, 10, 24, 15, 30), device: "ipad", taken: (x) => x === "Note (conflict 2026-11-24 1530 ipad).md" });
    expect(parseConflict(second)?.original).toBe("Note.md");
    expect(parseConflict("Note.md")).toBeNull();
  });

  test("each resolution keeps replaced text in the trash", async () => {
    const copy = "Note (conflict 2026-11-24 1530 ipad).md";
    for (const kind of ["keep-this", "keep-other", "keep-both", "merged"] as const) {
      const a = new FakeAdapter();
      a.put("Note.md", "mine\n");
      a.put(copy, "theirs\n");
      const now = new Date(2026, 10, 25);
      const out = await resolveConflict(fs(a), copy, kind === "merged" ? { kind, text: "both\n" } : { kind }, now);
      const vis = a.visible();
      const trash = [...a.files.keys()].filter((p) => p.startsWith(".trash/yase/2026-11-25/")).map((p) => a.text(p)).sort();
      if (kind === "keep-this") (expect(vis).toEqual(new Map([["Note.md", "mine\n"]])), expect(trash).toEqual(["theirs\n"]));
      if (kind === "keep-other") (expect(vis).toEqual(new Map([["Note.md", "theirs\n"]])), expect(trash).toEqual(["mine\n", "theirs\n"]));
      if (kind === "merged") (expect(vis).toEqual(new Map([["Note.md", "both\n"]])), expect(trash).toEqual(["mine\n", "theirs\n"]));
      if (kind === "keep-both") {
        expect(out).toBe("Note (2026-11-24 1530 ipad).md");
        expect(vis).toEqual(new Map([["Note.md", "mine\n"], [out!, "theirs\n"]]));
        expect(isConflictCopy(out!)).toBe(false);
      }
    }
  });

  test("tracker counts copies, ignores trash, follows changes", async () => {
    const a = new FakeAdapter();
    a.put("A (conflict 2026-11-24 1530 ipad).md", "x");
    a.put(".trash/yase/2026-11-24/B (conflict 2026-11-24 1530 ipad).md", "x");
    a.put("C.md", "c");
    const t = new ConflictTracker();
    let changes = 0;
    t.onChange(() => changes++);
    await t.refresh(fs(a));
    expect(t.list).toEqual(["A (conflict 2026-11-24 1530 ipad).md"]);
    t.touched("D (conflict 2026-11-24 1530 phone).md", true);
    expect(t.count).toBe(2);
    a.files.delete("A (conflict 2026-11-24 1530 ipad).md");
    await t.update(fs(a), []);
    expect(t.list).toEqual([]); // D was never on disk, A is gone
    expect(changes).toBeGreaterThan(1);
  });
});

describe("merge draft", () => {
  test("markers only where the versions differ", () => {
    const d = mergeDraft("a\nb\nc\n", "a\nB\nc\nd\n");
    expect(d).toBe(`a\n${MARK_THIS}\nb\n=======\nB\n${MARK_OTHER}\nc\n${MARK_THIS}\n=======\nd\n${MARK_OTHER}\n`);
    expect(hasMarkers(d)).toBe(true);
    expect(mergeDraft("same\n", "same\n")).toBe("same\n");
    expect(hasMarkers("a\n<<<< not a marker\n")).toBe(false);
  });
  test("side by side rows line up", () => {
    expect(sideBySide("a\nb\n", "a\nc\nd\n")).toEqual([
      { kind: "same", left: "a", right: "a" },
      { kind: "change", left: "b", right: "c" },
      { kind: "change", left: null, right: "d" },
    ]);
  });
});

// ---------- controller ----------

describe("controller", () => {
  async function setupController(s: TestServer, shared?: FakeAdapter) {
    const fetch = requestUrlFetch(s.requestUrl);
    const r = await redeem(BASE, s.invite(), { platform: "t", version: "1", fetch });
    const t: Transport = new HttpTransport(BASE, r.token, { platform: "t", version: "1", fetch });
    const { initVault } = await import("@yase/core");
    const u = await initVault(t, { vaultId: r.vaultId, passphrase: "pw", kdf: FAST_KDF });
    const a = shared ?? new FakeAdapter();
    const { AdapterStateStore } = await import("../src/fs");
    let ps: PluginState = { v: 1, deviceName: "laptop" };
    const statuses: Status[] = [];
    const asked: MassChangeError[] = [];
    let answer = false;
    let reloads = 0;
    let now = Date.UTC(2026, 10, 24);
    const conflicts = new ConflictTracker();
    const c = new SyncController({
      fs: new VaultFs(a, { caseInsensitive: false, windowsNames: false, hidden: [".obsidian/plugins/yase"] }),
      state: new AdapterStateStore(a, ".obsidian/plugins/yase/state"),
      plugin: { load: async () => ps, save: async (x) => void (ps = x) },
      transport: () => t,
      unlock: async () => u,
      conflicts,
      clock: () => now,
      sleep: async () => {},
      ui: { status: (x) => void statuses.push(x), confirmMassChange: async (e) => (asked.push(e), answer), settingsChanged: () => void reloads++, warn: () => {}, error: () => {} },
    });
    return { c, a, t, statuses, asked, setAnswer: (v: boolean) => (answer = v), reloads: () => reloads, ps: () => ps, tick: (ms: number) => (now += ms) };
  }

  test("syncs, rehashes weekly, records its own writes", async () => {
    const s = srv();
    const x = await setupController(s);
    x.a.put("a.md", "a");
    const r = await x.c.run("manual");
    expect(r?.commitId).not.toBeNull();
    expect(x.ps().lastFullScan).toBe(Date.UTC(2026, 10, 24));
    expect(x.statuses.at(-1)?.kind).toBe("ok");
    x.tick(86_400_000);
    await x.c.run("interval");
    expect(x.ps().lastFullScan).toBe(Date.UTC(2026, 10, 24)); // not a week yet
    x.tick(WEEK_MS);
    const r3 = await x.c.run("interval");
    expect(r3?.hashed).toBeGreaterThan(0);
    expect(x.ps().lastFullScan).toBe(Date.UTC(2026, 10, 24) + 86_400_000 + WEEK_MS);
  });

  test("mass change asks first; no means nothing changes", async () => {
    const s = srv();
    const x = await setupController(s);
    for (let i = 0; i < 60; i++) x.a.put(`n${i}.md`, `note ${i}`);
    await x.c.run("manual");
    // Another device deletes them all.
    const other = await setupController(s);
    await other.c.run("manual");
    for (let i = 0; i < 60; i++) other.a.files.delete(`n${i}.md`);
    other.setAnswer(true);
    await other.c.run("manual");
    expect(other.asked.length).toBe(0); // local deletes are not guarded, only incoming ones
    x.setAnswer(false);
    await x.c.run("manual");
    expect(x.asked.length).toBe(1);
    expect(x.statuses.at(-1)?.kind).toBe("paused");
    expect(x.a.visible().size).toBe(60);
    x.setAnswer(true);
    await x.c.run("manual");
    expect(x.a.visible().size).toBe(0);
  });

  test("settings changes offer a reload; errors become a status", async () => {
    const s = srv();
    const x = await setupController(s);
    const y = await setupController(s);
    y.a.put(".obsidian/appearance.json", '{"theme":"obsidian"}');
    await y.c.run("manual");
    await x.c.run("manual");
    expect(x.reloads()).toBe(1);
    expect(describeError(new TransportError("401: bad token", 401)).kind).toBe("error");
    expect(describeError(new TransportError("503: down", 503)).kind).toBe("offline");
  });

  test("pointing the device at another vault starts over with a merge, deleting nothing", async () => {
    const s1 = srv();
    const x = await setupController(s1);
    for (let i = 0; i < 3; i++) x.a.put(`n${i}.md`, `note ${i}`);
    await x.c.run("manual");
    const s2 = srv();
    const y = await setupController(s2, x.a);
    const r = await y.c.run("manual");
    expect(r?.deleted).toBe(0);
    expect(x.a.visible().size).toBe(3);
    expect(y.ps().vaultId).toBe(s2.vault);
  });

  test("RecordingFs notes written paths", async () => {
    const a = new FakeAdapter();
    const r = new RecordingFs(new VaultFs(a, { caseInsensitive: false, windowsNames: false }));
    await r.write("x.md", new Uint8Array([1]));
    await r.rename("x.md", "y.md");
    await r.remove("y.md");
    expect([...r.written].sort()).toEqual(["x.md", "y.md"]);
  });
});
