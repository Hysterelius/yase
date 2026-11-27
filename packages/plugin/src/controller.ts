// Runs syncs for the plugin: unlock, the weekly full rehash, the mass-change question, status and
// errors. No `obsidian` import: the UI comes in through `Ui`.

import {
  MassChangeError, SyncEngine, TransportError, VaultNotInitialisedError, YaseError, isTransient,
  type FileStat, type Fs, type StateName, type StateStore, type SyncEvent, type SyncPhase, type SyncResult, type Transport, type UnlockedVault, type VaultPath,
} from "@yase/core";
import type { ConflictTracker } from "./conflicts";
import type { Trigger } from "./scheduler";

export const WEEK_MS = 7 * 86_400_000;
const STATE_DOCS: StateName[] = ["base", "scan-cache", "pending", "config", "ack"];

/** What the plugin keeps about itself. Lives in the state folder, never in data.json. */
export interface PluginState {
  v: 1;
  /** The vault the sync state in the state folder belongs to. */
  vaultId?: string;
  deviceId?: string;
  deviceName?: string;
  /** "server" once, when set up with "use the server copy". Cleared after the first sync. */
  first?: "merge" | "server";
  lastFullScan?: number;
  lastSync?: number;
}

export interface PluginStateStore {
  load(): Promise<PluginState>;
  save(s: PluginState): Promise<void>;
}

export type StatusKind = "setup" | "locked" | "idle" | "syncing" | "ok" | "offline" | "error" | "paused";

export interface Status {
  kind: StatusKind;
  text: string;
  phase?: SyncPhase;
  lastSync?: number;
  conflicts: number;
}

export interface Ui {
  status(s: Status): void;
  /** The sync would delete or overwrite many files. True to go ahead. */
  confirmMassChange(e: MassChangeError): Promise<boolean>;
  /** A file under .obsidian changed. Offer a reload, never reload by itself. */
  settingsChanged(): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface ControllerDeps {
  fs: Fs;
  state: StateStore;
  plugin: PluginStateStore;
  /** null when the plugin is not set up. */
  transport: () => Transport | null;
  /** null when locked (no key and the user did not give the passphrase). The trigger says whether asking is fine. */
  unlock: (t: Trigger) => Promise<UnlockedVault | null>;
  conflicts: ConflictTracker;
  ui: Ui;
  clock?: () => number;
  /** Extra paths core must not sync (this plugin's folder when the config folder is not .obsidian). */
  skip?: (p: VaultPath) => boolean;
  sleep?: (ms: number) => Promise<void>;
}

/** Records the paths a sync writes, so the plugin can ignore the vault events they cause. */
export class RecordingFs implements Fs {
  readonly written = new Set<VaultPath>();
  constructor(private inner: Fs) {}
  get caseInsensitive() {
    return this.inner.caseInsensitive;
  }
  get windowsNames() {
    return this.inner.windowsNames;
  }
  list() {
    return this.inner.list();
  }
  stat(p: VaultPath): Promise<FileStat | null> {
    return this.inner.stat(p);
  }
  read(p: VaultPath) {
    return this.inner.read(p);
  }
  write(p: VaultPath, d: Uint8Array) {
    this.written.add(p);
    return this.inner.write(p, d);
  }
  rename(a: VaultPath, b: VaultPath) {
    this.written.add(a).add(b);
    return this.inner.rename(a, b);
  }
  remove(p: VaultPath) {
    this.written.add(p);
    return this.inner.remove(p);
  }
}

const PHASE_TEXT: Record<SyncPhase, string> = {
  recover: "Finishing the last sync", head: "Checking the server", scan: "Looking for changes", load: "Reading the file list",
  merge: "Merging", upload: "Uploading", commit: "Saving", apply: "Writing files", finish: "Finishing",
};

export function describeError(e: unknown): { kind: StatusKind; text: string } {
  if (e instanceof TransportError) {
    if (e.status === 401 || e.status === 403) return { kind: "error", text: "The server refused this device. Check the device token, or add the device again." };
    if (e.status === 429) return { kind: "offline", text: "The server is busy. yase tries again later." };
    if (e.status >= 500) return { kind: "offline", text: `The server had a problem (${e.status}). yase tries again later.` };
    return { kind: "error", text: `The server said ${e.message}` };
  }
  if (isTransient(e)) return { kind: "offline", text: "Can't reach the server. yase tries again later." };
  if (e instanceof VaultNotInitialisedError) return { kind: "setup", text: "The vault is not set up on the server yet." };
  if (e instanceof YaseError) return { kind: "error", text: e.message };
  return { kind: "error", text: e instanceof Error ? e.message : String(e) };
}

export class SyncController {
  private status: Status = { kind: "idle", text: "Not synced yet", conflicts: 0 };
  /** Paths the last sync wrote, kept a short while after it ends. */
  private own = new Set<VaultPath>();
  private ownUntil = 0;
  private syncing = false;
  private clock: () => number;
  lastResult: SyncResult | null = null;

  constructor(private d: ControllerDeps) {
    this.clock = d.clock ?? Date.now;
    d.conflicts.onChange(() => this.set({ conflicts: d.conflicts.count }));
  }

  get current(): Status {
    return this.status;
  }

  private set(p: Partial<Status>): void {
    this.status = { ...this.status, ...p };
    this.d.ui.status(this.status);
  }

  /** True if a vault event for `path` came from a sync, not the user. */
  isOwnWrite(path: VaultPath): boolean {
    if (this.syncing) return this.own.has(path);
    return this.clock() < this.ownUntil && this.own.has(path);
  }

  async init(): Promise<void> {
    const s = await this.d.plugin.load();
    const p: Partial<Status> = { conflicts: this.d.conflicts.count };
    if (s.lastSync !== undefined) p.lastSync = s.lastSync;
    this.set(p);
  }

  /** One sync. Never throws; problems go to the status bar and a notice. */
  async run(trigger: Trigger): Promise<SyncResult | null> {
    const t = this.d.transport();
    if (!t) {
      this.set({ kind: "setup", text: "Not set up. Open the yase settings." });
      return null;
    }
    this.syncing = true;
    this.own = new Set();
    try {
      let u: UnlockedVault | null;
      try {
        u = await this.d.unlock(trigger);
      } catch (e) {
        const x = describeError(e);
        this.set(x);
        if (trigger === "manual" || x.kind === "error") this.d.ui.error(x.text);
        return null;
      }
      if (!u) {
        this.set({ kind: "locked", text: "Locked. Run Sync now and enter the passphrase." });
        return null;
      }
      let ps = await this.d.plugin.load();
      if (ps.vaultId !== u.config.vaultId) {
        // Sync state of another vault (the server or token changed). Starting over as a first
        // sync merges: same files match, others become conflict copies. Nothing is deleted.
        for (const n of STATE_DOCS) await this.d.state.delete(n);
        ps = { ...ps, vaultId: u.config.vaultId };
        delete ps.lastFullScan;
        await this.d.plugin.save(ps);
      }
      const now = this.clock();
      const full = ps.lastFullScan === undefined || now - ps.lastFullScan >= WEEK_MS;
      const fs = new RecordingFs(this.d.fs);
      this.own = fs.written;
      this.set({ kind: "syncing", text: "Syncing", phase: "recover" });
      const engine = new SyncEngine({
        fs, transport: t, state: this.d.state, keys: u.keys, config: u.config,
        device: ps.deviceName ?? "device", clock: this.clock,
        ...(this.d.skip ? { skip: this.d.skip } : {}),
        ...(this.d.sleep ? { sleep: this.d.sleep } : {}),
        onEvent: (e: SyncEvent) => {
          if (e.type === "phase") this.set({ phase: e.phase, text: PHASE_TEXT[e.phase] });
          else if (e.type === "progress" && e.total > 0) this.set({ text: `${PHASE_TEXT[e.phase]} ${e.done} of ${e.total}` });
        },
      });
      const opts = { full, ...(ps.first ? { first: ps.first } : {}) };
      let r: SyncResult;
      try {
        r = await engine.sync(opts);
      } catch (e) {
        if (!(e instanceof MassChangeError)) throw e;
        this.set({ kind: "paused", text: "Waiting for your answer" });
        if (!(await this.d.ui.confirmMassChange(e))) {
          this.set({ kind: "paused", text: "Sync stopped: it would change many files. Nothing was changed." });
          return null;
        }
        this.set({ kind: "syncing", text: "Syncing" });
        r = await engine.sync({ ...opts, allowMassChange: true });
      }
      const next: PluginState = { ...ps, lastSync: this.clock() };
      delete next.first;
      if (full) next.lastFullScan = now;
      await this.d.plugin.save(next);
      for (const w of r.warnings) this.d.ui.warn(w);
      await this.d.conflicts.update(this.d.fs, r.conflicts);
      if (r.changedSettings) this.d.ui.settingsChanged();
      this.lastResult = r;
      this.set({ kind: "ok", text: "Synced", lastSync: next.lastSync!, conflicts: this.d.conflicts.count });
      return r;
    } catch (e) {
      const x = describeError(e);
      this.set(x);
      if (trigger === "manual" || x.kind === "error") this.d.ui.error(x.text);
      return null;
    } finally {
      this.syncing = false;
      this.ownUntil = this.clock() + 3_000;
    }
  }
}
