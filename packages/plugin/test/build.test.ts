// Build the plugin, then run dist/main.js against a stub `obsidian` module, a fake vault adapter
// and a real server. It must register its parts, sync on open, and keep keys out of data.json.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SyncEngine, initVault, toHex, type UnlockedVault } from "@yase/core";
import { HttpTransport, redeemInvite } from "../../server/src/client";
import { build } from "../build";
import { AdapterStateStore, VaultFs } from "../src/fs";
import { FakeAdapter } from "./fake-adapter";
import { BASE, FAST_KDF, startServer, type TestServer } from "./server";

const dist = join(import.meta.dir, "..", "dist");
let sizes: { mainBytes: number; diffsBytes: number };
let srv: TestServer;

beforeAll(async () => {
  sizes = await build();
  srv = startServer();
});
afterAll(() => srv?.close());

test("the build writes exactly what Obsidian installs", () => {
  for (const f of ["main.js", "manifest.json", "styles.css"]) expect(existsSync(join(dist, f))).toBe(true);
  const manifest = JSON.parse(readFileSync(join(dist, "manifest.json"), "utf8"));
  expect(manifest.id).toBe("yase");
  expect(manifest.minAppVersion).toBe("1.13.0");
  const root = JSON.parse(readFileSync(join(import.meta.dir, "../../../manifest.json"), "utf8"));
  const versions = JSON.parse(readFileSync(join(import.meta.dir, "../../../versions.json"), "utf8"));
  const pkg = JSON.parse(readFileSync(join(import.meta.dir, "../package.json"), "utf8"));
  expect(root.version).toBe(pkg.version);
  expect(versions[root.version]).toBe(root.minAppVersion);
  const main = readFileSync(join(dist, "main.js"), "utf8");
  expect(main).not.toContain("bun:sqlite");
  expect(main).toContain("YaseDiffs");
  // The diff library is a string inside main.js, not code that runs at load.
  expect(sizes.diffsBytes).toBeGreaterThan(50_000);
  console.log(`main.js ${(sizes.mainBytes / 1024).toFixed(0)} KB, diff view ${(sizes.diffsBytes / 1024).toFixed(0)} KB of it`);
});

// ---------- a stub of the obsidian module ----------

const el = (): Record<string, unknown> => {
  const e: Record<string, unknown> & { text?: string } = {};
  Object.assign(e, {
    addClass() {}, toggleClass() {}, setAttr() {}, onClickEvent() {},
    setText(t: string) {
      e.text = t;
    },
  });
  return e;
};

function stubObsidian(log: { notices: string[] }) {
  class Component {
    registerEvent() {}
    registerDomEvent() {}
    register() {}
  }
  class Plugin extends Component {
    commands: { id: string; name: string; callback: () => void }[] = [];
    views: string[] = [];
    protocols: Record<string, (p: Record<string, string>) => void> = {};
    tabs: unknown[] = [];
    status = el();
    stored: unknown;
    saved: unknown[] = [];
    constructor(public app: unknown, public manifest: { id: string; dir: string; version: string }) {
      super();
    }
    async loadData() {
      return this.stored;
    }
    async saveData(d: unknown) {
      this.saved.push(JSON.parse(JSON.stringify(d)));
    }
    addCommand(c: { id: string; name: string; callback: () => void }) {
      this.commands.push(c);
    }
    registerView(t: string) {
      this.views.push(t);
    }
    addSettingTab(t: unknown) {
      this.tabs.push(t);
    }
    registerObsidianProtocolHandler(a: string, h: (p: Record<string, string>) => void) {
      this.protocols[a] = h;
    }
    addRibbonIcon() {
      return el();
    }
    addStatusBarItem() {
      return this.status;
    }
  }
  class Notice {
    constructor(m: unknown) {
      log.notices.push(String(m));
    }
    hide() {}
  }
  class Base {
    constructor(..._a: unknown[]) {}
  }
  return {
    Plugin, Notice, TFile: class {}, Modal: Base, Setting: Base, PluginSettingTab: Base, ItemView: Base,
    Platform: { isLinux: true, isDesktopApp: true, isWin: false, isMacOS: false, isIosApp: false, isAndroidApp: false },
    requestUrl: srv.requestUrl,
  };
}

test("main.js loads with a stub obsidian, syncs on open, and data.json holds only the settings", async () => {
  // Device one makes the vault and a note.
  const r1 = await redeemInvite(BASE, srv.invite("laptop"), "t", "1", srv.fetch);
  const t1 = new HttpTransport(BASE, r1.token, { platform: "t", version: "1", fetch: srv.fetch });
  const made = await initVault(t1, { vaultId: r1.vaultId, passphrase: "pw", kdf: FAST_KDF });
  const u: UnlockedVault = made;
  const laptop = new FakeAdapter();
  laptop.put("Hello.md", "from the laptop\n");
  const syncLaptop = () =>
    new SyncEngine({
      fs: new VaultFs(laptop, { caseInsensitive: false, windowsNames: false, hidden: [".obsidian/plugins/yase"] }),
      transport: t1, state: new AdapterStateStore(laptop, ".obsidian/plugins/yase/state"), keys: u.keys, config: u.config,
      device: "laptop", clock: Date.now,
    }).sync();
  await syncLaptop();

  // Device two is the plugin, already set up: token in data.json, master key in secret storage.
  const r2 = await redeemInvite(BASE, srv.invite("phone"), "t", "1", srv.fetch);
  const log = { notices: [] as string[] };
  const obsidian = stubObsidian(log);
  const phone = new FakeAdapter();
  const secrets = new Map<string, string>([[`yase-${r1.vaultId}`, toHex(made.keys.masterKey)]]);
  const app = {
    vault: { configDir: ".obsidian", adapter: phone, on: () => ({}) },
    workspace: { onLayoutReady: (f: () => void) => f(), on: () => ({}), getLeavesOfType: () => [] },
    secretStorage: { getSecret: (id: string) => secrets.get(id) ?? null, setSecret: (id: string, v: string) => void secrets.set(id, v) },
  };
  const code = readFileSync(join(dist, "main.js"), "utf8");
  const mod = { exports: {} as Record<string, unknown> };
  const req = (name: string) => {
    if (name === "obsidian") return obsidian;
    throw new Error(`unexpected require ${name}`);
  };
  const fakeDocument = { visibilityState: "visible", createDocumentFragment: () => ({}) };
  new Function("module", "exports", "require", "document", "window", code)(mod, mod.exports, req, fakeDocument, {});
  const Yase = (mod.exports.default ?? mod.exports) as new (app: unknown, m: unknown) => InstanceType<typeof obsidian.Plugin> & { onload(): Promise<void> };
  const p = new Yase(app, { id: "yase", dir: ".obsidian/plugins/yase", version: "0.1.0" });
  p.stored = { serverUrl: BASE, deviceToken: r2.token, intervalMinutes: 0, passphrase: "should be dropped" };
  await p.onload();

  expect(p.commands.map((c) => c.id).sort()).toEqual(["add-device", "change-passphrase", "forget-key", "new-recovery-key", "setup-invite", "show-conflicts", "show-devices", "sync-now"]);
  expect(p.views.sort()).toEqual(["yase-conflicts", "yase-devices", "yase-resolve"]);
  expect(Object.keys(p.protocols)).toEqual(["yase-setup"]);
  expect(p.tabs.length).toBe(1);

  const waitFor = async (f: () => boolean, what: string) => {
    for (let i = 0; i < 200 && !f(); i++) await Bun.sleep(10);
    if (!f()) throw new Error(`timed out waiting for ${what}; notices: ${log.notices.join(" | ")}; status: ${String(p.status.text)}`);
  };
  await waitFor(() => phone.files.has("Hello.md"), "the first pull");
  expect(phone.text("Hello.md")).toBe("from the laptop\n");
  await waitFor(() => String(p.status.text).startsWith("yase: synced"), "status");

  phone.put("From phone.md", "hi\n");
  p.commands.find((c) => c.id === "sync-now")!.callback();
  await waitFor(() => String(p.status.text).startsWith("yase: synced") && log.notices.length === 0, "the push");
  await Bun.sleep(50);
  await syncLaptop();
  expect(laptop.text("From phone.md")).toBe("hi\n");

  // Nothing but the three settings is ever saved, and no key material. The stray passphrase was scrubbed.
  expect(p.saved.length).toBeGreaterThan(0);
  expect(JSON.stringify(p.saved)).not.toContain("should be dropped");
  for (const d of p.saved) expect(Object.keys(d as object).sort()).toEqual(["deviceToken", "intervalMinutes", "serverUrl"]);
  expect(JSON.stringify(p.saved)).not.toContain(toHex(made.keys.masterKey));
  for (const [path, f] of phone.files) if (path.startsWith(".obsidian/plugins/yase/")) expect(new TextDecoder().decode(f.data)).not.toContain(toHex(made.keys.masterKey));
});
