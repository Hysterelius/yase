// The settings tab: exactly four settings. Server URL, device token, passphrase, auto-sync interval.
//
// The tab is declarative (Obsidian 1.13+), so Obsidian draws it like its own tabs and indexes it
// for settings search.
//
// Never let a promise resolve to a `Setting`. `Setting` has a `then(cb)` method for chaining, so
// it is a thenable: a promise that resolves to one calls `then` again forever and freezes the
// app. So every callback here has a block body, and nothing async returns a `Setting`.

import { PluginSettingTab, type App, type Plugin, type Setting, type SettingDefinitionItem } from "obsidian";
import { serverUrlProblem, type Settings } from "../settings";

export interface SettingsHost {
  settings: Settings;
  saveSettings(next: Settings): Promise<void>;
  /** Unlock with this passphrase and keep the key. Returns a problem, or null. */
  enterPassphrase(p: string): Promise<string | null>;
  /** One line on whether the vault is unlocked. Synchronous, so the row never changes after it is drawn. */
  keyState(): string;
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
    ];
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
