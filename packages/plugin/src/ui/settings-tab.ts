// The settings tab: exactly four settings. Server URL, device token, passphrase, auto-sync interval.

import { PluginSettingTab, Setting, type App, type Plugin } from "obsidian";
import { serverUrlProblem, type Settings } from "../settings";

export interface SettingsHost {
  settings: Settings;
  saveSettings(next: Settings): Promise<void>;
  /** Unlock with this passphrase and keep the key. Returns a problem, or null. */
  enterPassphrase(p: string): Promise<string | null>;
  keyState(): Promise<string>;
}

export class YaseSettingTab extends PluginSettingTab {
  constructor(app: App, plugin: Plugin, private host: SettingsHost) {
    super(app, plugin);
  }

  override display(): void {
    const el = this.containerEl;
    el.empty();
    const s = this.host.settings;
    const save = (p: Partial<Settings>) => this.host.saveSettings({ ...this.host.settings, ...p });

    const url = new Setting(el)
      .setName("Server URL")
      .setDesc("The address of your yase server, like https://yase.example.com.")
      .addText((t) =>
        t.setPlaceholder("https://").setValue(s.serverUrl).onChange(async (v) => {
          const problem = v ? serverUrlProblem(v.trim()) : null;
          url.descEl.setText(problem ?? "The address of your yase server, like https://yase.example.com.");
          if (!problem) await save({ serverUrl: v.trim() });
        }),
      );

    new Setting(el)
      .setName("Device token")
      .setDesc("Filled in when you scan an invite. Each device has its own.")
      .addText((t) => {
        t.inputEl.type = "password";
        t.inputEl.autocomplete = "off";
        t.setValue(s.deviceToken).onChange((v) => save({ deviceToken: v.trim() }));
      });

    const pass = new Setting(el).setName("Passphrase").setDesc("Checking...");
    let typed = "";
    pass.addText((t) => {
      t.inputEl.type = "password";
      t.inputEl.autocomplete = "off";
      t.setPlaceholder("Vault passphrase").onChange((v) => (typed = v));
    });
    pass.addButton((b) =>
      b.setButtonText("Unlock").onClick(async () => {
        b.setDisabled(true);
        const problem = await this.host.enterPassphrase(typed);
        b.setDisabled(false);
        pass.setDesc(problem ?? (await this.host.keyState()));
      }),
    );
    void this.host.keyState().then((d) => pass.setDesc(d));

    new Setting(el)
      .setName("Auto-sync interval")
      .setDesc("Minutes between syncs. 0 turns it off. yase also syncs when Obsidian opens and a few seconds after you stop typing.")
      .addText((t) => {
        t.inputEl.type = "number";
        t.inputEl.min = "0";
        t.setValue(String(s.intervalMinutes)).onChange((v) => {
          const n = Number(v);
          if (Number.isFinite(n) && n >= 0) void save({ intervalMinutes: n });
        });
      });
  }
}
