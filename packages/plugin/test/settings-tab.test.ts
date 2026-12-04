// The settings tab against a fake `obsidian` module.
//
// Obsidian's real `Setting` has `then(cb) { cb(this); return this }`, so it is a thenable. A
// promise that resolves to one loops on the microtask queue forever and freezes the app. That is
// what 0.1.0 did on opening the tab. The fake copies that `then`, counts the calls and throws
// after a few, so the bug fails a test instead of hanging it.

import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import fc from "fast-check";
import { DEFAULT_SETTINGS, cleanSettings, type Settings } from "../src/settings";

let thenCalls = 0;

class FakeInput {
  type = "text";
  autocomplete = "";
}

class FakeText {
  inputEl = new FakeInput();
  value = "";
  placeholder = "";
  change: ((v: string) => unknown) | null = null;
  setValue(v: string) {
    this.value = v;
    return this;
  }
  setPlaceholder(p: string) {
    this.placeholder = p;
    return this;
  }
  onChange(cb: (v: string) => unknown) {
    this.change = cb;
    return this;
  }
}

class FakeButton {
  text = "";
  disabled = false;
  click: (() => unknown) | null = null;
  setButtonText(t: string) {
    this.text = t;
    return this;
  }
  setDisabled(d: boolean) {
    this.disabled = d;
    return this;
  }
  onClick(cb: () => unknown) {
    this.click = cb;
    return this;
  }
}

class FakeSetting {
  desc = "";
  texts: FakeText[] = [];
  buttons: FakeButton[] = [];
  setDesc(d: string) {
    this.desc = d;
    return this;
  }
  addText(cb: (t: FakeText) => unknown) {
    const t = new FakeText();
    this.texts.push(t);
    cb(t);
    return this;
  }
  addButton(cb: (b: FakeButton) => unknown) {
    const b = new FakeButton();
    this.buttons.push(b);
    cb(b);
    return this;
  }
  // Same as Obsidian's, plus a guard.
  then(cb: (s: this) => unknown) {
    if (++thenCalls > 50) throw new Error("Setting.then looped: a promise resolved to a Setting");
    cb(this);
    return this;
  }
}

class FakePluginSettingTab {
  icon = "";
  containerEl = {};
  constructor(public app: unknown, public plugin: unknown) {}
}

mock.module("obsidian", () => ({ PluginSettingTab: FakePluginSettingTab, Setting: FakeSetting }));
const { YaseSettingTab } = await import("../src/ui/settings-tab");

/** Let every queued promise job and timer run. A looping thenable throws inside this. */
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

interface RenderDef {
  name: string;
  render: (s: FakeSetting) => unknown;
}
interface ControlDef {
  name: string;
  control: { type: string; key: string; min?: number; max?: number; validate?: (v: string) => unknown };
}
type Def = RenderDef | ControlDef;
interface GroupDef {
  type: "group";
  heading: string;
  items: Def[];
}
/** The tab is two groups, Status then Settings. Most tests want the rows. */
const flatDefs = (tab: { getSettingDefinitions(): unknown }): Def[] =>
  (tab.getSettingDefinitions() as unknown as GroupDef[]).flatMap((g) => g.items);
const statusHost = {
  statusRows: () => [{ name: "Setup", text: "set" }],
  checkServer: async () => ({ ok: true, text: "Connected to server 0.3.0." }),
  deviceName: async () => "ipad",
  renameDevice: async (_n: string) => null as string | null,
};

function setup(over: Partial<Settings> = {}) {
  const saved: Settings[] = [];
  const typed: string[] = [];
  let state = "Locked. Enter the vault passphrase.";
  const host = {
    settings: { ...DEFAULT_SETTINGS, ...over },
    async saveSettings(next: Settings) {
      const clean = cleanSettings(next);
      Object.assign(host.settings, clean);
      saved.push(clean);
    },
    async enterPassphrase(p: string) {
      typed.push(p);
      await Promise.resolve();
      if (p !== "right") return "Wrong passphrase. Try again.";
      state = "Unlocked.";
      return null;
    },
    keyState: () => (host.settings.serverUrl && host.settings.deviceToken ? state : "Set the server URL and device token first."),
    ...statusHost,
  };
  const tab = new YaseSettingTab({} as never, {} as never, host);
  const defs = flatDefs(tab);
  const byName = (n: string) => {
    const d = defs.find((x) => x.name === n);
    if (!d) throw new Error(`no setting ${n}`);
    return d;
  };
  const rendered = (n: string) => {
    const d = byName(n);
    if (!("render" in d)) throw new Error(`${n} is not a render row`);
    const s = new FakeSetting();
    d.render(s);
    return s;
  };
  return { tab, host, saved, typed, defs, byName, rendered };
}

beforeEach(() => {
  thenCalls = 0;
});

describe("settings tab", () => {
  test("the fake catches the 0.1.0 freeze", async () => {
    // The old tab did this to fill in the passphrase line.
    const s = new FakeSetting();
    const looped = Promise.resolve("x").then((d) => s.setDesc(d));
    await expect(looped).rejects.toThrow("looped");
    expect(thenCalls).toBeGreaterThan(50);
  });

  test("a status group, then exactly the five settings, in order", () => {
    const { tab } = setup();
    const groups = tab.getSettingDefinitions() as unknown as GroupDef[];
    expect(groups.map((g) => g.heading)).toEqual(["Status", "Settings"]);
    expect(groups[0]!.items.map((d) => d.name)).toEqual(["Server", "Setup"]);
    expect(groups[1]!.items.map((d) => d.name)).toEqual(["Server URL", "Device token", "Passphrase", "Auto-sync interval", "Device name"]);
  });

  test("the server row checks at once and shows the answer", async () => {
    const { rendered } = setup();
    const s = rendered("Server");
    expect(s.desc).toBe("Checking…");
    await settle();
    expect(s.desc).toBe("OK: Connected to server 0.3.0.");
  });

  test("the device name row fills in the name and renames", async () => {
    const { rendered, host } = setup();
    const asked: string[] = [];
    host.renameDevice = async (n: string) => {
      asked.push(n);
      return null;
    };
    const s = rendered("Device name");
    await settle();
    expect(s.texts[0]!.value).toBe("ipad");
    await s.texts[0]!.change!("work laptop");
    await s.buttons[0]!.click!();
    expect(asked).toEqual(["work laptop"]);
    expect(s.desc).toContain("work laptop");
  });

  test("drawing every row and settling never resolves a promise to a Setting", async () => {
    const { defs } = setup();
    for (const d of defs) if ("render" in d) d.render(new FakeSetting());
    await settle();
    expect(thenCalls).toBe(0);
  });

  test("the passphrase row shows the key state at once, with no async update", () => {
    const { rendered } = setup({ serverUrl: "https://a.example", deviceToken: "t" });
    const s = rendered("Passphrase");
    expect(s.desc).toBe("Locked. Enter the vault passphrase.");
    expect(s.texts[0]!.inputEl.type).toBe("password");
    expect(s.texts[0]!.inputEl.autocomplete).toBe("off");
  });

  test("unlock: a wrong passphrase shows the problem, the right one shows the new state", async () => {
    const { rendered, typed } = setup({ serverUrl: "https://a.example", deviceToken: "t" });
    const s = rendered("Passphrase");
    const input = s.texts[0]!;
    const button = s.buttons[0]!;
    expect(button.text).toBe("Unlock");

    input.change!("wrong");
    await button.click!();
    await settle();
    expect(s.desc).toBe("Wrong passphrase. Try again.");
    expect(button.disabled).toBe(false);

    input.change!("right");
    await button.click!();
    await settle();
    expect(s.desc).toBe("Unlocked.");
    expect(typed).toEqual(["wrong", "right"]);
    expect(thenCalls).toBe(0);
  });

  test("an unlock that ends after the tab is drawn again reports on the row now showing", async () => {
    const { rendered } = setup({ serverUrl: "https://a.example", deviceToken: "t" });
    const old = rendered("Passphrase");
    old.texts[0]!.change!("right");
    const pending = old.buttons[0]!.click!();
    // Obsidian draws the tab again, for example after the user went to another tab and back.
    const now = rendered("Passphrase");
    expect(now.desc).toBe("Locked. Enter the vault passphrase.");
    await pending;
    await settle();
    expect(now.desc).toBe("Unlocked.");
    expect(thenCalls).toBe(0);
  });

  test("device token: masked, saved trimmed", async () => {
    const { rendered, saved, host } = setup({ deviceToken: "old" });
    const s = rendered("Device token");
    const t = s.texts[0]!;
    expect(t.inputEl.type).toBe("password");
    expect(t.value).toBe("old");
    await t.change!("  new-token  ");
    await settle();
    expect(host.settings.deviceToken).toBe("new-token");
    expect(saved.at(-1)?.deviceToken).toBe("new-token");
    expect(thenCalls).toBe(0);
  });

  test("the passphrase line follows the server URL and token as they are saved", async () => {
    const { tab, rendered } = setup();
    const pass = rendered("Passphrase");
    expect(pass.desc).toBe("Set the server URL and device token first.");
    await tab.setControlValue("serverUrl", "https://a.example");
    await rendered("Device token").texts[0]!.change!("tok");
    await settle();
    expect(pass.desc).toBe("Locked. Enter the vault passphrase.");
    expect(thenCalls).toBe(0);
  });

  test("controls read and write through the host, cleaned", async () => {
    const { tab, host, saved } = setup({ serverUrl: "https://a.example" });
    expect(tab.getControlValue("serverUrl")).toBe("https://a.example");
    expect(tab.getControlValue("intervalMinutes")).toBe(5);
    expect(tab.getControlValue("nope")).toBeUndefined();

    await tab.setControlValue("serverUrl", " https://b.example/ ");
    expect(host.settings.serverUrl).toBe("https://b.example");
    await tab.setControlValue("intervalMinutes", 12.4);
    expect(host.settings.intervalMinutes).toBe(12);
    await tab.setControlValue("nope", 1);
    expect(saved).toHaveLength(2);
    expect(Object.keys(saved.at(-1)!).sort()).toEqual(["deviceToken", "intervalMinutes", "serverUrl"]);
  });

  test("server URL: empty is allowed, a bad URL is rejected inline", () => {
    const { byName } = setup();
    const d = byName("Server URL");
    if (!("control" in d)) throw new Error("not a control");
    expect(d.control).toMatchObject({ type: "text", key: "serverUrl" });
    const v = d.control.validate!;
    expect(v("")).toBeUndefined();
    expect(v("https://yase.example.com")).toBeUndefined();
    expect(v("ftp://x")).toBe("The server URL must start with https://");
    expect(v("not a url")).toBe("That is not a valid URL.");
  });

  test("interval is a number control from 0 to a day", () => {
    const { byName } = setup();
    const d = byName("Auto-sync interval");
    if (!("control" in d)) throw new Error("not a control");
    expect(d.control).toMatchObject({ type: "number", key: "intervalMinutes", min: 0, max: 1440 });
  });
});

// ---------- Property: random use of the tab ----------
//
// A model run: random edits, junk values, unlocks that pass, fail or throw, saves that fail,
// clicks while an unlock is still running, and the tab drawn again mid-flight. After every step
// no promise may resolve to a Setting and the settings must be clean. Whenever everything has
// settled, the passphrase line must say the right thing and the button must work.

const seed = process.env.YASE_PROP_SEED ? Number(process.env.YASE_PROP_SEED) : process.env.CI ? 20261127 : Math.floor(Math.random() * 2 ** 31);
const runs = Number(process.env.YASE_PROP_RUNS ?? 300);

type Outcome = "ok" | "wrong" | "throws" | "throws-string";
type Act =
  | { k: "control"; key: string; value: unknown }
  | { k: "token"; v: string }
  | { k: "type"; v: string }
  | { k: "click"; outcome: Outcome; delay: number }
  | { k: "saves"; fail: boolean }
  | { k: "redraw" }
  | { k: "settle" };

const junk = fc.oneof(
  fc.string(),
  fc.constantFrom("https://yase.example.com", "https://yase.example.com///", " http://10.0.0.2:8080 ", "ftp://x", "not a url", ""),
  fc.double(),
  fc.integer({ min: -5, max: 5000 }),
  fc.constantFrom(null, undefined, true, {}, [], "12", "-1", "1e9"),
);
const actArb: fc.Arbitrary<Act> = fc.oneof(
  fc.record({ k: fc.constant("control" as const), key: fc.constantFrom("serverUrl", "deviceToken", "intervalMinutes", "junk", "__proto__", "constructor"), value: junk }),
  fc.record({ k: fc.constant("token" as const), v: fc.oneof(fc.string(), fc.constantFrom("", "  tok  ", "tok")) }),
  fc.record({ k: fc.constant("type" as const), v: fc.oneof(fc.string(), fc.constantFrom("", "right")) }),
  fc.record({ k: fc.constant("click" as const), outcome: fc.constantFrom<Outcome>("ok", "wrong", "throws", "throws-string"), delay: fc.constantFrom(0, 1, 3) }),
  fc.record({ k: fc.constant("saves" as const), fail: fc.boolean() }),
  fc.constant({ k: "redraw" as const }),
  fc.constant({ k: "settle" as const }),
);

const ticks = async (n: number) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

/** Mirrors YasePlugin: settings change in memory at once, then data.json is written. */
function modelHost() {
  const events: { problem: string | null }[] = [];
  const outcomes: { outcome: Outcome; delay: number }[] = [];
  let failSaves = false;
  let unlocked = false;
  let disk: Settings | null = null;
  let lastWriteOk = true;
  const host = {
    settings: { ...DEFAULT_SETTINGS },
    async saveSettings(next: Settings) {
      const prev = { ...host.settings };
      const clean = cleanSettings(next);
      Object.assign(host.settings, clean);
      if (prev.serverUrl !== clean.serverUrl || prev.deviceToken !== clean.deviceToken) unlocked = false;
      const snapshot = { ...clean };
      const fail = failSaves;
      await ticks(1);
      lastWriteOk = !fail;
      if (fail) throw new Error("disk full");
      disk = snapshot;
    },
    async enterPassphrase(p: string): Promise<string | null> {
      const o = outcomes.shift() ?? { outcome: "wrong" as const, delay: 0 };
      await ticks(o.delay);
      if (o.outcome === "throws") throw new Error("boom");
      if (o.outcome === "throws-string") throw "plain string";
      if (o.outcome === "wrong" || p !== "right") return "Wrong passphrase. Try again.";
      unlocked = true;
      return null;
    },
    keyState: () => (!isConfigured(host.settings) ? "Set up first." : unlocked ? "Unlocked." : "Locked."),
    ...statusHost,
  };
  return {
    host,
    outcomes,
    events,
    setFail: (f: boolean) => {
      failSaves = f;
    },
    disk: () => disk,
    lastWriteOk: () => lastWriteOk,
  };
}

const { isConfigured } = await import("../src/settings");

describe("settings tab, property", () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => {
    unhandled.push(e);
  };
  beforeAll(() => {
    process.on("unhandledRejection", onUnhandled);
  });
  afterAll(() => {
    process.off("unhandledRejection", onUnhandled);
  });

  test(`random use never freezes, loses a setting or leaves a stale line (seed ${seed}, ${runs} runs)`, async () => {
    try {
      await fc.assert(
        fc.asyncProperty(fc.array(actArb, { maxLength: 40 }), async (acts) => {
          thenCalls = 0;
          unhandled.length = 0;
          const m = modelHost();
          const tab = new YaseSettingTab({} as never, {} as never, m.host);

          let rows: { token: FakeSetting; pass: FakeSetting; cleanups: (() => void)[] } | null = null;
          const draw = () => {
            for (const c of rows?.cleanups ?? []) c();
            const defs = flatDefs(tab);
            const cleanups: (() => void)[] = [];
            const made = new Map<string, FakeSetting>();
            for (const d of defs) {
              if (!("render" in d)) continue;
              const s = new FakeSetting();
              const c = d.render(s);
              if (typeof c === "function") cleanups.push(c as () => void);
              made.set(d.name, s);
            }
            rows = { token: made.get("Device token")!, pass: made.get("Passphrase")!, cleanups };
          };
          draw();

          // Every problem an unlock reported. The line may show one of these, or the key state.
          const problems = new Set<string>();
          const enter = m.host.enterPassphrase;
          m.host.enterPassphrase = async (p) => {
            try {
              const r = await enter(p);
              if (r) problems.add(r);
              return r;
            } catch (e) {
              problems.add(e instanceof Error ? e.message : String(e));
              throw e;
            }
          };

          const settleAll = async () => {
            await settle();
            const r = rows!;
            expect(r.pass.buttons[0]!.disabled).toBe(false);
            expect(r.pass.desc === m.host.keyState() || problems.has(r.pass.desc)).toBe(true);
            if (m.lastWriteOk() && m.disk()) expect(m.disk()).toEqual({ ...m.host.settings });
            expect(unhandled).toEqual([]);
            // Probe: a save that works brings the line back to the key state exactly.
            m.setFail(false);
            await tab.setControlValue("intervalMinutes", m.host.settings.intervalMinutes);
            await settle();
            expect(r.pass.desc).toBe(m.host.keyState());
            expect(m.disk()).toEqual({ ...m.host.settings });
            // Probe: the right passphrase unlocks, and the button works again after.
            r.pass.texts[0]!.change!("right");
            m.outcomes.push({ outcome: "ok", delay: 1 });
            await r.pass.buttons[0]!.click!();
            await settle();
            expect(r.pass.buttons[0]!.disabled).toBe(false);
            expect(r.pass.desc).toBe(m.host.keyState());
            if (isConfigured(m.host.settings)) expect(r.pass.desc).toBe("Unlocked.");
          };

          for (const a of acts) {
            const r = rows!;
            if (a.k === "control") await tab.setControlValue(a.key, a.value).catch(() => {});
            else if (a.k === "token") void r.token.texts[0]!.change!(a.v);
            else if (a.k === "type") r.pass.texts[0]!.change!(a.v);
            else if (a.k === "saves") m.setFail(a.fail);
            else if (a.k === "redraw") draw();
            else if (a.k === "settle") await settleAll();
            else {
              const b = r.pass.buttons[0]!;
              // A disabled button takes no clicks, as in the DOM.
              if (!b.disabled) {
                m.outcomes.push({ outcome: a.outcome, delay: a.delay });
                void b.click!();
              }
            }
            expect(thenCalls).toBe(0);
            expect(cleanSettings(m.host.settings)).toEqual(m.host.settings);
            expect(Object.keys(m.host.settings).sort()).toEqual(["deviceToken", "intervalMinutes", "serverUrl"]);
            expect(({} as Record<string, unknown>).polluted).toBeUndefined();
          }
          await settleAll();
        }),
        { seed, numRuns: runs },
      );
    } catch (e) {
      console.error(`fast-check seed for the settings tab: ${seed} (YASE_PROP_SEED=${seed} to repeat)`);
      throw e;
    }
  }, 120_000);
});
