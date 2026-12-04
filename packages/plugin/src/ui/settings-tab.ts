// The settings tab: five settings (server URL, device token, passphrase, auto-sync interval, device
// name), under a read-only status section that says whether this device is set up and working.
//
// The tab is declarative (Obsidian 1.13+), so Obsidian draws it like its own tabs and indexes it
// for settings search.
//
// Never let a promise resolve to a `Setting`. `Setting` has a `then(cb)` method for chaining, so
// it is a thenable: a promise that resolves to one calls `then` again forever and freezes the
// app. So every callback here has a block body, and nothing async returns a `Setting`.

import { PluginSettingTab, type App, type Plugin, type Setting, type SettingDefinitionItem, type SettingGroupItem } from "obsidian";
import { serverUrlProblem, type Settings } from "../settings";

export interface SettingsHost {
  settings: Settings;
  saveSettings(next: Settings): Promise<void>;
  /** Unlock with this passphrase and keep the key. Returns a problem, or null. */
  enterPassphrase(p: string): Promise<string | null>;
  /** One line on whether the vault is unlocked. Synchronous, so the row never changes after it is drawn. */
  keyState(): string;
  /** Read-only status lines: setup, key, last sync, conflicts, version. */
  statusRows(): { name: string; text: string }[];
  /** Ask the server, and say in words whether it works. */
  checkServer(): Promise<{ ok: boolean; text: string }>;
  deviceName(): Promise<string>;
  /** Rename this device on the server. Returns a problem, or null. */
  renameDevice(name: string): Promise<string | null>;
}

type Key = keyof Settings;
const KEYS: readonly Key[] = ["serverUrl", "deviceToken", "intervalMinutes"];
const isKey = (k: string): k is Key => (KEYS as readonly string[]).includes(k);
const TOKEN_DESC = "Filled in when you scan an invite. Each device has its own.";
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class YaseSettingTab extends PluginSettingTab {
  /** The passphrase row while it is drawn, so its line can follow the server URL and token. */
  private passRow: Setting | null = null;

  constructor(app: App, plugin: Plugin, private host: SettingsHost) {
    super(app, plugin);
    this.icon = "refresh-cw";
  }

  override getControlValue(key: string): unknown {
    return isKey(key) ? this.host.settings[key] : undefined;
  }

  override async setControlValue(key: string, value: unknown): Promise<void> {
    if (!isKey(key)) return;
    await this.save({ [key]: value });
  }

  private async save(p: Partial<Settings>): Promise<void> {
    try {
      await this.host.saveSettings({ ...this.host.settings, ...p });
    } finally {
      // The settings change in memory even when writing data.json fails, so update the line anyway.
      this.passRow?.setDesc(this.host.keyState());
    }
  }

  override getSettingDefinitions(): SettingDefinitionItem<Key>[] {
    return [
      {
        type: "group",
        heading: "Status",
        items: [
          {
            name: "Server",
            desc: "Checking…",
            aliases: ["status", "connection", "version"],
            render: (s) => {
              this.serverRow(s);
            },
          },
          ...this.host.statusRows().map((r) => ({
            name: r.name,
            desc: r.text,
            render: (s: Setting) => {
              // Read again when drawn, so the line is current each time the tab opens.
              const now = this.host.statusRows().find((x) => x.name === r.name);
              s.setDesc(now?.text ?? r.text);
            },
          })),
        ],
      },
      {
        type: "group",
        heading: "Settings",
        items: this.editableItems(),
      },
    ];
  }

  private editableItems(): SettingGroupItem<Key>[] {
    return [
      {
        name: "Server URL",
        desc: "The address of your yase server, like https://yase.example.com.",
        control: {
          type: "text",
          key: "serverUrl",
          placeholder: "https://",
          validate: (v) => {
            const url = v.trim();
            return url ? (serverUrlProblem(url) ?? undefined) : undefined;
          },
        },
      },
      {
        name: "Device token",
        desc: TOKEN_DESC,
        aliases: ["token"],
        render: (s) => {
          this.deviceToken(s);
        },
      },
      {
        name: "Passphrase",
        desc: "Unlocks the vault key on this device.",
        aliases: ["unlock", "password", "key"],
        render: (s) => this.passphrase(s),
      },
      {
        name: "Auto-sync interval",
        desc: "Minutes between syncs. 0 turns it off. yase also syncs when Obsidian opens and a few seconds after you stop typing.",
        aliases: ["sync", "minutes"],
        control: { type: "number", key: "intervalMinutes", min: 0, max: 24 * 60, step: 1, placeholder: "5" },
      },
      {
        name: "Device name",
        desc: "Shows in the Devices view and in conflict copy names, like \"Note (conflict … ipad).md\".",
        aliases: ["name", "rename", "device"],
        render: (s) => {
          this.deviceNameRow(s);
        },
      },
    ];
  }

  /** Checks the server each time the tab is drawn, with a button to check again. */
  private serverRow(s: Setting): void {
    let run = 0;
    const check = async () => {
      const mine = ++run;
      s.setDesc("Checking…");
      let r: { ok: boolean; text: string };
      try {
        r = await this.host.checkServer();
      } catch (e) {
        r = { ok: false, text: message(e) };
      }
      if (mine === run) s.setDesc(`${r.ok ? "OK" : "Problem"}: ${r.text}`);
    };
    s.addButton((b) => {
      b.setButtonText("Check again").onClick(async () => {
        await check();
      });
    });
    void check();
  }

  private deviceNameRow(s: Setting): void {
    let typed = "";
    s.addText((t) => {
      t.setPlaceholder("For example ipad or work laptop").onChange((v) => {
        typed = v;
      });
      void this.host.deviceName().then((n) => {
        typed = n;
        t.setValue(n);
      });
    });
    s.addButton((b) => {
      b.setButtonText("Rename").onClick(async () => {
        b.setDisabled(true);
        let problem: string | null;
        try {
          problem = await this.host.renameDevice(typed);
        } catch (e) {
          problem = message(e);
        } finally {
          b.setDisabled(false);
        }
        s.setDesc(problem ?? `Renamed to "${typed.trim()}". New conflict copies use it from the next sync.`);
      });
    });
  }

  /** A password field, so the token is not on screen. The text control has no password mode. */
  private deviceToken(s: Setting): void {
    s.addText((t) => {
      t.inputEl.type = "password";
      t.inputEl.autocomplete = "off";
      t.setValue(this.host.settings.deviceToken).onChange(async (v) => {
        // Nothing awaits this handler, so a failed save must not become an unhandled rejection.
        try {
          await this.save({ deviceToken: v.trim() });
          s.setDesc(TOKEN_DESC);
        } catch (e) {
          s.setDesc(`Could not save the token: ${message(e)}`);
        }
      });
    });
  }

  /** The passphrase is never saved here. Unlock derives the key and puts it in secret storage. */
  private passphrase(s: Setting): () => void {
    this.passRow = s;
    s.setDesc(this.host.keyState());
    let typed = "";
    const unlock = async (b: { setDisabled(d: boolean): unknown }) => {
      b.setDisabled(true);
      let problem: string | null;
      try {
        problem = await this.host.enterPassphrase(typed);
      } catch (e) {
        problem = message(e);
      } finally {
        b.setDisabled(false);
      }
      // The tab may have been drawn again while this ran. Report on the row that is showing.
      (this.passRow ?? s).setDesc(problem ?? this.host.keyState());
    };
    s.addText((t) => {
      t.inputEl.type = "password";
      t.inputEl.autocomplete = "off";
      t.setPlaceholder("Vault passphrase").onChange((v) => {
        typed = v;
      });
    });
    s.addButton((b) => {
      b.setButtonText("Unlock").onClick(async () => {
        await unlock(b);
      });
    });
    return () => {
      if (this.passRow === s) this.passRow = null;
    };
  }
}
