// The Obsidian plugin. A thin layer: core does the syncing, this file wires it to Obsidian.

import { Notice, Platform, Plugin, TFile, requestUrl, type TAbstractFile } from "obsidian";
import { changeVaultPassphrase, isSkipped, previewFirstSync, renewRecoveryKey, type MassChangeError, type StateName, type Transport, type UnlockedVault, type VaultPath } from "@yase/core";
import { ConflictTracker } from "./conflicts";
import { SyncController, type PluginState, type PluginStateStore, type Status } from "./controller";
import { AdapterStateStore, VaultFs, readJson, writeJson, type AdapterLike } from "./fs";
import { requestUrlFetch, type RequestUrlLike } from "./http";
import { QUIT_BUDGET_MS, Scheduler, type Trigger } from "./scheduler";
import { KeyStore, unlock, type SecretStoreLike } from "./secrets";
import { DEFAULT_SETTINGS, cleanSettings, isConfigured, type Settings } from "./settings";
import type { HttpTransport } from "../../server/src/client";
import { PROTOCOL_ACTION, deviceNameOf, hasHistory, makeTransport, openOrCreate, parseSetupParams, redeem, setupLink, type ClientInfo } from "./setup";
import { askFirstSync, askPassphrase, askText, confirm, showInvite, showRecoveryKey } from "./ui/modals";
import { YaseSettingTab } from "./ui/settings-tab";
import { ConflictsView, DevicesView, ResolveView, VIEW_CONFLICTS, VIEW_DEVICES, VIEW_RESOLVE, type ViewHost } from "./ui/views";

const STATE_DOCS: StateName[] = ["base", "scan-cache", "pending", "config", "ack"];

function platformName(): string {
  if (Platform.isIosApp) return "ios";
  if (Platform.isAndroidApp) return "android";
  if (Platform.isMacOS) return "mac";
  if (Platform.isWin) return "windows";
  return "linux";
}

function ago(ms: number): string {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export default class YasePlugin extends Plugin implements ViewHost {
  override settings: Settings = { ...DEFAULT_SETTINGS };
  fs!: VaultFs;
  conflicts = new ConflictTracker();
  private adapter!: AdapterLike;
  private dir = "";
  private state!: AdapterStateStore;
  private plugin!: PluginStateStore;
  private keys!: KeyStore;
  private keySaved = false;
  private unlocked: UnlockedVault | null = null;
  private controller!: SyncController;
  private scheduler!: Scheduler;
  private statusEl: HTMLElement | null = null;
  private settingsNotice: Notice | null = null;
  /** Layout is ready, so syncing may start. */
  private started = false;
  /**
   * Set up and started. Until then yase does no work at all: no file events, no timers, no
   * vault listing. So an unused or half set up yase costs Obsidian nothing.
   */
  private active = false;

  override async onload(): Promise<void> {
    const raw: unknown = await this.loadData();
    this.settings = cleanSettings(raw);
    // data.json holds the three settings and nothing else. Drop anything else found there.
    if (raw && JSON.stringify(raw) !== JSON.stringify(this.settings)) await this.saveData({ ...this.settings });
    const configDir = this.app.vault.configDir;
    this.dir = this.manifest.dir ?? `${configDir}/plugins/${this.manifest.id}`;
    this.adapter = this.app.vault.adapter as unknown as AdapterLike;
    // Android shared storage, iOS, macOS and Windows ignore case. Linux does not.
    const caseInsensitive = !(Platform.isLinux && Platform.isDesktopApp);
    this.fs = new VaultFs(this.adapter, { caseInsensitive, windowsNames: Platform.isWin, hidden: [this.dir] });
    this.state = new AdapterStateStore(this.adapter, `${this.dir}/state`);
    const pluginFile = `${this.dir}/state/plugin.json`;
    this.plugin = {
      load: async () => ((await readJson(this.adapter, pluginFile).catch(() => null)) as PluginState | null) ?? { v: 1 },
      save: (s) => writeJson(this.adapter, pluginFile, s),
    };
    const store = (this.app as unknown as { secretStorage?: SecretStoreLike }).secretStorage;
    this.keys = new KeyStore(store && typeof store.getSecret === "function" ? store : null);

    const own = (p: VaultPath) => p.startsWith(this.dir + "/") || p === `${configDir}/workspace.json` || p === `${configDir}/workspace-mobile.json`;
    this.controller = new SyncController({
      fs: this.fs, state: this.state, plugin: this.plugin, conflicts: this.conflicts,
      transport: () => this.transport(),
      unlock: (t) => this.unlock(t),
      ...(configDir !== ".obsidian" ? { skip: own } : {}),
      ui: {
        status: (s) => this.showStatus(s),
        confirmMassChange: (e) => this.confirmMassChange(e),
        settingsChanged: () => this.offerReload(),
        warn: (m) => console.warn(`yase: ${m}`),
        error: (m) => new Notice(`yase: ${m}`, 8000),
      },
    });
    this.scheduler = new Scheduler((t) => this.controller.run(t).then((r) => r !== null));

    this.registerView(VIEW_CONFLICTS, (leaf) => new ConflictsView(leaf, this));
    this.registerView(VIEW_RESOLVE, (leaf) => new ResolveView(leaf, this));
    this.registerView(VIEW_DEVICES, (leaf) => new DevicesView(leaf, this));
    this.addSettingTab(new YaseSettingTab(this.app, this, {
      settings: this.settings,
      saveSettings: (s) => this.saveSettings(s),
      enterPassphrase: (p) => this.enterPassphrase(p),
      keyState: () => this.keyState(),
      statusRows: () => this.statusRows(),
      checkServer: () => this.checkServer(),
      deviceName: async () => (await this.plugin.load()).deviceName ?? "",
      renameDevice: (n) => this.renameDevice(n),
    }));
    this.registerObsidianProtocolHandler(PROTOCOL_ACTION, (p) => void this.setupFromInvite(p.server, p.invite));

    this.addCommand({ id: "sync-now", name: "Sync now", callback: () => this.requestSync() });
    this.addCommand({ id: "show-conflicts", name: "Show conflicts", callback: () => void this.openView(VIEW_CONFLICTS) });
    this.addCommand({ id: "show-devices", name: "Show devices", callback: () => void this.openView(VIEW_DEVICES) });
    this.addCommand({ id: "add-device", name: "Add a device", callback: () => void this.addDevice() });
    this.addCommand({ id: "setup-invite", name: "Set up with an invite", callback: () => void this.setupManually() });
    this.addCommand({ id: "change-passphrase", name: "Change the passphrase", callback: () => void this.changePassphrase() });
    this.addCommand({ id: "new-recovery-key", name: "Make a new recovery key", callback: () => void this.newRecoveryKey() });
    this.addCommand({ id: "forget-key", name: "Forget the key on this device", callback: () => void this.forgetKey() });
    this.addRibbonIcon("refresh-cw", "yase: Sync now", () => this.requestSync());

    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass("yase-status");
    this.statusEl.onClickEvent(() => (this.conflicts.count ? void this.openView(VIEW_CONFLICTS) : this.requestSync()));

    this.app.workspace.onLayoutReady(() => void this.start());
  }

  private async start(): Promise<void> {
    const onFile = (f: TAbstractFile, exists = true) => {
      if (!this.active || (!(f instanceof TFile) && exists)) return;
      this.conflicts.touched(f.path, exists);
      if (!this.controller.isOwnWrite(f.path) && !isSkipped(f.path)) this.scheduler.edited();
    };
    this.registerEvent(this.app.vault.on("create", (f) => onFile(f)));
    this.registerEvent(this.app.vault.on("modify", (f) => onFile(f)));
    this.registerEvent(this.app.vault.on("delete", (f) => onFile(f, false)));
    this.registerEvent(this.app.vault.on("rename", (f, old) => {
      if (!this.active) return;
      this.conflicts.touched(old, false);
      onFile(f);
    }));
    // Going to the background (mobile) or quitting (desktop): best effort only.
    this.registerDomEvent(document, "visibilitychange", () => {
      if (this.active && document.visibilityState === "hidden") void this.scheduler.trigger("background");
    });
    // Obsidian shows "Saving..." and waits for every quit task, with no time limit. So only add one
    // when there are unsynced edits, and never wait longer than QUIT_BUDGET_MS.
    this.registerEvent(this.app.workspace.on("quit", (tasks) => {
      if (!this.active || this.controller.current.kind === "locked" || !this.scheduler.dirty) return;
      tasks.add(() => this.scheduler.flush(QUIT_BUDGET_MS));
    }));

    await this.controller.init();
    this.started = true;
    if (isConfigured(this.settings)) await this.activate("open");
    else this.showStatus({ ...this.controller.current, kind: "setup", text: "Not set up" });
  }

  /** Start syncing: once at launch if set up, or as soon as the settings make it set up. */
  private async activate(trigger: Trigger): Promise<void> {
    if (this.active || !this.started) return;
    this.active = true;
    await this.conflicts.refresh(this.fs).catch((e) => console.error("yase: could not list conflicts", e));
    if (!this.active) return;
    this.scheduler.setInterval(this.settings.intervalMinutes);
    void this.scheduler.trigger(trigger);
  }

  /** Back to doing nothing, for example when the token is cleared. */
  private deactivate(): void {
    this.active = false;
    this.scheduler.setInterval(0);
    this.showStatus({ ...this.controller.current, kind: "setup", text: "Not set up" });
  }

  override onunload(): void {
    void this.scheduler?.stop();
    this.settingsNotice?.hide();
  }

  // ---------- Plumbing ----------

  private client(): ClientInfo {
    return { platform: `obsidian-${platformName()}`, version: this.manifest.version, fetch: requestUrlFetch(requestUrl as unknown as RequestUrlLike) };
  }

  transport(): HttpTransport | null {
    if (!isConfigured(this.settings)) return null;
    return makeTransport(this.settings.serverUrl, this.settings.deviceToken, this.client());
  }

  requestSync(): void {
    void this.scheduler.trigger("manual");
  }

  private async unlock(trigger: Trigger): Promise<UnlockedVault | null> {
    if (this.unlocked) return this.unlocked;
    const t = this.transport();
    if (!t) return null;
    const interactive = trigger === "manual" || trigger === "open";
    const u = await unlock(t, this.keys, interactive ? (p) => askPassphrase(this.app, p) : async () => null);
    if (u) {
      this.unlocked = u;
      this.keySaved = this.keys.get(u.config.vaultId) !== null && this.keys.persistent;
    }
    return u;
  }

  async saveSettings(next: Settings): Promise<void> {
    // A copy: Object.assign below changes this.settings in place.
    const prev = { ...this.settings };
    const clean = cleanSettings(next);
    Object.assign(this.settings, clean);
    // data.json holds these three values and nothing else.
    await this.saveData({ ...clean });
    if (prev.serverUrl !== clean.serverUrl || prev.deviceToken !== clean.deviceToken) this.unlocked = null;
    if (!isConfigured(clean)) {
      if (this.active) this.deactivate();
    } else if (!this.active) {
      // Not "open": that may ask for the passphrase, and the settings tab has its own Unlock.
      await this.activate("background");
    } else {
      this.scheduler.setInterval(clean.intervalMinutes);
    }
  }

  private showStatus(s: Status): void {
    if (!this.statusEl) return;
    let text: string;
    if (s.kind === "syncing") text = `yase: ${s.text.toLowerCase()}`;
    else if (s.kind === "ok" || (s.kind === "idle" && s.lastSync)) text = `yase: synced ${s.lastSync ? ago(s.lastSync) : ""}`.trim();
    else if (s.kind === "offline") text = "yase: offline";
    else if (s.kind === "locked") text = "yase: locked";
    else if (s.kind === "setup") text = "yase: not set up";
    else if (s.kind === "paused") text = "yase: paused";
    else if (s.kind === "error") text = "yase: error";
    else text = "yase";
    if (s.conflicts) text += ` · ${s.conflicts} conflict${s.conflicts === 1 ? "" : "s"}`;
    this.statusEl.setText(text);
    this.statusEl.setAttr("aria-label", s.text);
    this.statusEl.toggleClass("yase-status-problem", s.kind === "error" || s.conflicts > 0);
  }

  private confirmMassChange(e: MassChangeError): Promise<boolean> {
    return confirm(this.app, "Large change", [
      `This sync would delete ${e.deletes} and overwrite ${e.overwrites} of the ${e.total} files on this device.`,
      "That can be right, for example after you reorganised a folder on another device. Replaced files go to .trash/yase and stay in history.",
      "Nothing has changed yet.",
    ], "Go ahead", true);
  }

  private offerReload(): void {
    this.settingsNotice?.hide();
    const frag = document.createDocumentFragment();
    frag.createSpan({ text: "Settings changed. Reload Obsidian to apply. " });
    const b = frag.createEl("button", { text: "Reload" });
    b.onclick = () => (this.app as unknown as { commands: { executeCommandById(id: string): void } }).commands.executeCommandById("app:reload");
    this.settingsNotice = new Notice(frag, 0);
  }

  async openView(type: string, state?: Record<string, unknown>): Promise<void> {
    const ws = this.app.workspace;
    let leaf = type === VIEW_RESOLVE ? null : ws.getLeavesOfType(type)[0] ?? null;
    if (!leaf) leaf = type === VIEW_RESOLVE ? ws.getLeaf("tab") : ws.getRightLeaf(false);
    if (!leaf) return;
    await leaf.setViewState({ type, active: true, ...(state ? { state } : {}) });
    await ws.revealLeaf(leaf);
  }

  openResolve(copy: VaultPath): Promise<void> {
    return this.openView(VIEW_RESOLVE, { copy });
  }

  // ---------- Status in the settings tab ----------

  private statusRows(): { name: string; text: string }[] {
    const s = this.controller.current;
    const when = s.lastSync ? ` Last synced ${new Date(s.lastSync).toLocaleString()}.` : "";
    return [
      { name: "Setup", text: isConfigured(this.settings) ? "The server URL and device token are set." : "Not set up. Scan an invite, or run \"yase: Set up with an invite\"." },
      { name: "Vault key", text: this.keyState() },
      { name: "Last sync", text: `${s.text}.${when}`.replace(/\.\./g, ".") },
      { name: "Conflicts", text: s.conflicts ? `${s.conflicts} conflict cop${s.conflicts === 1 ? "y" : "ies"}. Run "yase: Show conflicts".` : "None." },
      { name: "Plugin version", text: this.manifest.version },
    ];
  }

  /** Ask the server for its status. Says what is wrong in plain words, including a version mismatch. */
  private async checkServer(): Promise<{ ok: boolean; text: string }> {
    const t = this.transport();
    if (!t) return { ok: false, text: "Not set up yet." };
    const mine = this.manifest.version;
    try {
      const s = await t.status();
      const v = s.serverVersion;
      if (!v) return { ok: false, text: `Reachable, but the server is older than this plugin (${mine}). Update the server.` };
      const minor = (x: string) => x.split(".").slice(0, 2).join(".");
      if (minor(v) !== minor(mine)) return { ok: false, text: `Server ${v}, plugin ${mine}. Update the older one: the first two numbers must match.` };
      const mb = (s.liveBytes / 1048576).toFixed(1);
      return { ok: true, text: `Connected to server ${v}. ${s.commitCount} commits, ${mb} MB in the current vault.` };
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (status === 401 || status === 403) return { ok: false, text: "The server refused this device's token. It may be revoked. Add the device again with a new invite." };
      if (status === 404) return { ok: false, text: "The address answered, but not as a yase server. Check the server URL." };
      return { ok: false, text: `Can't reach the server: ${(e as Error).message}` };
    }
  }

  private async renameDevice(name: string): Promise<string | null> {
    const t = this.transport();
    if (!t) return "Set up the device first.";
    const clean = name.trim();
    if (!clean || clean.length > 100) return "Enter a name of 1 to 100 characters.";
    try {
      await t.renameDevice(clean);
      const st = await this.plugin.load();
      await this.plugin.save({ ...st, deviceName: clean });
      return null;
    } catch (e) {
      return `Could not rename: ${(e as Error).message}`;
    }
  }

  // ---------- Keys ----------

  private keyState(): string {
    if (!isConfigured(this.settings)) return "Set the server URL and device token first, or scan an invite.";
    if (this.unlocked) {
      return this.keySaved
        ? "Unlocked. The key is in Obsidian's secret storage, so you won't be asked again."
        : "Unlocked for now. Secret storage is not available, so yase asks for the passphrase each launch.";
    }
    return "Locked. Enter the vault passphrase.";
  }

  private async enterPassphrase(p: string): Promise<string | null> {
    const t = this.transport();
    if (!t) return "Set the server URL and device token first.";
    let problem: string | null = null;
    let asked = false;
    try {
      const u = await unlock(t, this.keys, async (pr) => {
        if (asked) {
          problem = pr;
          return null;
        }
        asked = true;
        return p;
      });
      if (!u) return problem ?? "Enter the passphrase.";
      this.unlocked = u;
      this.keySaved = this.keys.persistent && this.keys.get(u.config.vaultId) !== null;
      this.requestSync();
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  }

  private async forgetKey(): Promise<void> {
    const t = this.transport();
    const vaultId = this.unlocked?.config.vaultId ?? (await this.plugin.load()).vaultId;
    if (vaultId) this.keys.clear(vaultId);
    this.unlocked = null;
    new Notice(t ? "yase: The key is gone from this device. The next sync asks for the passphrase." : "yase: Nothing to forget.");
  }

  private async needUnlocked(): Promise<{ t: Transport; u: UnlockedVault } | null> {
    const t = this.transport();
    if (!t) {
      new Notice("yase: Set up this device first.");
      return null;
    }
    const u = await this.unlock("manual").catch((e: Error) => (new Notice(`yase: ${e.message}`), null));
    return u ? { t, u } : null;
  }

  private async changePassphrase(): Promise<void> {
    const x = await this.needUnlocked();
    if (!x) return;
    const p = await askPassphrase(this.app, null, "new");
    if (!p) return;
    await changeVaultPassphrase(x.t, x.u.keys, p);
    new Notice("yase: Passphrase changed. Devices that are set up keep working. New devices need the new passphrase.");
  }

  private async newRecoveryKey(): Promise<void> {
    const x = await this.needUnlocked();
    if (!x) return;
    if (!(await confirm(this.app, "New recovery key", ["The old recovery key stops working."], "Make new key", true))) return;
    const key = await renewRecoveryKey(x.t, x.u.keys);
    await showRecoveryKey(this.app, key, "This is the new recovery key. The old one no longer works.");
  }

  // ---------- Devices and setup ----------

  async addDevice(): Promise<void> {
    const t = this.transport();
    if (!t) return void new Notice("yase: Set up this device first.");
    const v = await askText(this.app, "Add a device", [{ name: "Device name", desc: "For example ipad or work laptop. It shows in conflict copy names." }], "Make invite");
    const name = v?.[0]?.trim();
    if (!name) return;
    try {
      const r = await t.createInvite(name);
      showInvite(this.app, setupLink(this.settings.serverUrl, r.invite), r.invite, this.settings.serverUrl, r.expiresAt);
    } catch (e) {
      new Notice(`yase: Could not make an invite: ${(e as Error).message}`);
    }
  }

  private async setupManually(): Promise<void> {
    const v = await askText(this.app, "Set up with an invite", [
      { name: "Server URL", value: this.settings.serverUrl },
      { name: "Invite", desc: "The 25-character code from the other device or from yase-server device add. Case and spaces don't matter." },
    ], "Set up");
    if (v) await this.setupFromInvite(v[0], v[1]);
  }

  async setupFromInvite(server: string | undefined, invite: string | undefined): Promise<void> {
    const p = parseSetupParams({ server, invite });
    if (!p) return void new Notice("yase: That setup link is not valid.");
    if (isConfigured(this.settings) && !(await confirm(this.app, "Replace this setup?", ["This device is already set up. Set it up again with the new invite?"], "Replace"))) return;
    await this.scheduler.stop();
    try {
      await this.setup(p.server, p.invite);
    } finally {
      this.scheduler = new Scheduler((t) => this.controller.run(t).then((r) => r !== null));
      this.scheduler.setInterval(this.active ? this.settings.intervalMinutes : 0);
    }
    if (this.unlocked) this.requestSync();
  }

  private async setup(server: string, invite: string): Promise<void> {
    const c = this.client();
    let r;
    try {
      r = await redeem(server, invite, c);
    } catch (e) {
      return void new Notice(`yase: The invite did not work (${(e as Error).message}). It may be used or expired. Make a new one.`, 10000);
    }
    // The invite works once, so keep the token before asking anything else.
    await this.saveSettings({ ...this.settings, serverUrl: server, deviceToken: r.token });
    const prev = await this.plugin.load();
    if (prev.vaultId !== r.vaultId) for (const d of STATE_DOCS) await this.state.delete(d);
    const t = makeTransport(server, r.token, c);
    const o = await openOrCreate(t, r.vaultId, this.keys, {
      newPassphrase: () => askPassphrase(this.app, null, "new"),
      passphrase: (pr) => askPassphrase(this.app, pr),
    });
    const deviceName = await deviceNameOf(t, r.deviceId, platformName());
    const next: PluginState = { v: 1, vaultId: r.vaultId, deviceId: r.deviceId, deviceName };
    if (!o) {
      await this.plugin.save(next);
      return void new Notice("yase: Almost done. Enter the passphrase in the yase settings to finish.", 10000);
    }
    this.unlocked = o.vault;
    this.keySaved = o.keySaved;
    if (o.recoveryKey) await showRecoveryKey(this.app, o.recoveryKey);
    if (!o.created && (await hasHistory(t))) {
      const local = (await this.fs.list()).filter((f) => !f.startsWith(this.app.vault.configDir + "/") && !isSkipped(f));
      if (local.length) {
        // Count what matches before asking, so the choice is an informed one. A failure only hides the numbers.
        const notice = new Notice("yase: Comparing this vault with the server…", 0);
        const preview = await previewFirstSync(t, o.vault.keys, o.vault.config, this.fs).catch(() => null);
        notice.hide();
        next.first = (await askFirstSync(this.app, preview)) ?? "merge";
      }
    }
    await this.plugin.save(next);
    new Notice(`yase: This device is set up as "${deviceName}".`);
  }
}
