// The conflicts list, the Resolve conflict view and the read-only Devices view.

import { ItemView, Notice, Setting, type WorkspaceLeaf, type ViewStateResult } from "obsidian";
import type { Fs, Transport, VaultPath } from "@yase/core";
import { parseConflict, resolveConflict, type ConflictTracker, type Resolution } from "../conflicts";
import { diffOptions, loadDiffs, type DiffsFileDiff } from "../diffs/load";
import { hasMarkers, mergeDraft, sideBySide } from "../merge-draft";
import { confirm } from "./modals";

export const VIEW_CONFLICTS = "yase-conflicts";
export const VIEW_RESOLVE = "yase-resolve";
export const VIEW_DEVICES = "yase-devices";

export interface ViewHost {
  fs: Fs;
  conflicts: ConflictTracker;
  transport(): Transport | null;
  requestSync(): void;
  openResolve(copy: VaultPath): Promise<void>;
  addDevice(): Promise<void>;
}

const dec = new TextDecoder("utf-8", { fatal: true });

async function readText(fs: Fs, path: VaultPath): Promise<string | null> {
  if (!(await fs.stat(path))) return "";
  try {
    return dec.decode(await fs.read(path));
  } catch {
    return null; // not text
  }
}

export class ConflictsView extends ItemView {
  private off: (() => void) | null = null;
  constructor(leaf: WorkspaceLeaf, private host: ViewHost) {
    super(leaf);
  }
  getViewType() {
    return VIEW_CONFLICTS;
  }
  getDisplayText() {
    return "yase conflicts";
  }
  override getIcon() {
    return "git-compare";
  }
  override async onOpen() {
    this.off = this.host.conflicts.onChange(() => this.draw());
    this.draw();
  }
  override async onClose() {
    this.off?.();
  }
  private draw(): void {
    const el = this.contentEl;
    el.empty();
    el.addClass("yase-view");
    const list = this.host.conflicts.list;
    el.createEl("h4", { text: list.length ? `${list.length} conflict ${list.length === 1 ? "copy" : "copies"}` : "No conflicts" });
    if (!list.length) {
      el.createEl("p", { cls: "yase-muted", text: "When two devices change the same note and yase can't merge the changes, it keeps both. The other version shows up here." });
      return;
    }
    for (const copy of list) {
      const c = parseConflict(copy);
      const s = new Setting(el).setName(c?.original ?? copy).setDesc(c ? `From ${c.device}, ${c.stamp}` : copy);
      s.addButton((b) => b.setButtonText("Resolve").setCta().onClick(() => void this.host.openResolve(copy)));
    }
  }
}

export class ResolveView extends ItemView {
  private copy: VaultPath | null = null;
  private diff: DiffsFileDiff | null = null;
  constructor(leaf: WorkspaceLeaf, private host: ViewHost) {
    super(leaf);
  }
  getViewType() {
    return VIEW_RESOLVE;
  }
  getDisplayText() {
    return this.copy ? `Resolve: ${parseConflict(this.copy)?.original ?? this.copy}` : "Resolve conflict";
  }
  override getIcon() {
    return "git-merge";
  }
  override getState(): Record<string, unknown> {
    return this.copy ? { copy: this.copy } : {};
  }
  override async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const s = state as { copy?: unknown } | null;
    this.copy = typeof s?.copy === "string" ? s.copy : null;
    await super.setState(state, result);
    await this.draw();
  }
  override async onClose() {
    this.diff?.cleanUp();
  }

  private async draw(): Promise<void> {
    const el = this.contentEl;
    this.diff?.cleanUp();
    this.diff = null;
    el.empty();
    el.addClass("yase-view", "yase-resolve");
    const copy = this.copy;
    const c = copy ? parseConflict(copy) : null;
    if (!copy || !c) return void el.createEl("p", { text: "Pick a conflict in the yase conflicts list." });
    if (!(await this.host.fs.stat(copy))) return void el.createEl("p", { text: "This conflict copy is gone. It may be resolved already." });
    const mine = await readText(this.host.fs, c.original);
    const other = await readText(this.host.fs, copy);
    el.createEl("h4", { text: c.original });
    el.createEl("p", { cls: "yase-muted", text: `${c.original} changed on this device and on ${c.device} at the same time. Pick one, keep both, or edit a merged version.` });

    const act = (r: Resolution, label: string) => async () => {
      try {
        await resolveConflict(this.host.fs, copy, r);
        this.host.conflicts.touched(copy, false);
        new Notice(`yase: ${label}. The change syncs next.`);
        this.host.requestSync();
        this.leaf.detach();
      } catch (e) {
        new Notice(`yase: ${(e as Error).message}`);
      }
    };
    const bar = new Setting(el);
    bar.addButton((b) => b.setButtonText("Keep this device's").onClick(act({ kind: "keep-this" }, "Kept this device's version")));
    bar.addButton((b) => b.setButtonText(`Keep ${c.device}'s`).onClick(act({ kind: "keep-other" }, `Kept the version from ${c.device}`)));
    bar.addButton((b) => b.setButtonText("Keep both").onClick(act({ kind: "keep-both" }, "Kept both")));

    if (mine === null || other === null) {
      el.createEl("p", { text: "This is not a text file, so there is no diff to show. Pick a version, or keep both." });
      return;
    }
    bar.addButton((b) => b.setButtonText("Edit merged").setCta().onClick(() => this.editMerged(mine, other, copy)));

    const box = el.createDiv({ cls: "yase-diff" });
    // Say which side is which, and where each came from. Left is always this device.
    const head = box.createDiv({ cls: "yase-diff-head" });
    const side = (title: string, where: string) => {
      const d = head.createDiv({ cls: "yase-diff-side" });
      d.createDiv({ cls: "yase-diff-title", text: title });
      d.createDiv({ cls: "yase-muted", text: where });
    };
    side("This device", `In ${c.original}. Your version, as it is now.`);
    side(`From ${c.device}`, `Synced at ${c.stamp}. Saved as ${copy}.`);
    const body = box.createDiv();
    const lib = loadDiffs();
    if (lib) {
      try {
        const d = new lib.FileDiff(diffOptions());
        d.render({ oldFile: { name: c.original, contents: mine, lang: "text" }, newFile: { name: copy, contents: other, lang: "text" }, containerWrapper: body });
        this.diff = d;
        return;
      } catch (e) {
        console.error("yase: diff view failed, using the plain one", e);
        body.empty();
      }
    }
    const table = body.createEl("table", { cls: "yase-plain-diff" });
    for (const r of sideBySide(mine, other)) {
      const tr = table.createEl("tr", { cls: r.kind === "change" ? "yase-change" : "" });
      tr.createEl("td", { text: r.left ?? "", cls: r.left === null ? "yase-empty" : "" });
      tr.createEl("td", { text: r.right ?? "", cls: r.right === null ? "yase-empty" : "" });
    }
  }

  private editMerged(mine: string, other: string, copy: VaultPath): void {
    const el = this.contentEl;
    el.querySelector(".yase-diff")?.remove();
    el.querySelector(".yase-editor")?.remove();
    const wrap = el.createDiv({ cls: "yase-editor" });
    wrap.createEl("p", { cls: "yase-muted", text: "Where the versions differ, both are shown between marker lines. Edit the text until it reads right, then save. The markers exist only here." });
    const ta = wrap.createEl("textarea", { cls: "yase-merge-text" });
    ta.value = mergeDraft(mine, other);
    new Setting(wrap)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => void this.draw()))
      .addButton((b) =>
        b.setButtonText("Save merged").setCta().onClick(async () => {
          if (hasMarkers(ta.value) && !(await confirm(this.app, "Markers left", ["The text still has marker lines. Save it anyway?"], "Save"))) return;
          try {
            await resolveConflict(this.host.fs, copy, { kind: "merged", text: ta.value });
            this.host.conflicts.touched(copy, false);
            new Notice("yase: Saved the merged text. It syncs next.");
            this.host.requestSync();
            this.leaf.detach();
          } catch (e) {
            new Notice(`yase: ${(e as Error).message}`);
          }
        }),
      );
  }
}

export class DevicesView extends ItemView {
  constructor(leaf: WorkspaceLeaf, private host: ViewHost) {
    super(leaf);
  }
  getViewType() {
    return VIEW_DEVICES;
  }
  getDisplayText() {
    return "yase devices";
  }
  override getIcon() {
    return "monitor-smartphone";
  }
  override async onOpen() {
    await this.draw();
  }
  private async draw(): Promise<void> {
    const el = this.contentEl;
    el.empty();
    el.addClass("yase-view");
    const t = this.host.transport();
    if (!t) return void el.createEl("p", { text: "yase is not set up on this device." });
    new Setting(el)
      .addButton((b) => b.setButtonText("Refresh").onClick(() => void this.draw()))
      .addButton((b) => b.setButtonText("Add device").setCta().onClick(() => void this.host.addDevice()));
    let data;
    try {
      data = await t.devices();
    } catch (e) {
      return void el.createEl("p", { text: `Could not load the devices: ${(e as Error).message}` });
    }
    const when = (ms: number | null) => (ms ? new Date(ms).toLocaleString() : "never");
    el.createEl("h4", { text: "Devices" });
    const dt = el.createEl("table", { cls: "yase-table" });
    const head = dt.createEl("tr");
    for (const h of ["Name", "Platform", "Last seen", "Last IP", "Synced to"]) head.createEl("th", { text: h });
    for (const d of data.devices) {
      const tr = dt.createEl("tr", { cls: d.revoked ? "yase-revoked" : "" });
      tr.createEl("td", { text: d.revoked ? `${d.name} (revoked)` : d.name });
      tr.createEl("td", { text: `${d.platform} ${d.version}` });
      tr.createEl("td", { text: when(d.lastSeen) });
      tr.createEl("td", { text: d.lastIp ?? "-" });
      tr.createEl("td", { text: d.baseCommit?.slice(0, 8) ?? "-" });
    }
    el.createEl("p", { cls: "yase-muted", text: "Revoke a lost device on the server: yase-server device revoke." });
    el.createEl("h4", { text: "Recent events" });
    const et = el.createEl("table", { cls: "yase-table" });
    const names = new Map(data.devices.map((d) => [d.deviceId, d.name]));
    for (const e of data.events.slice(0, 20)) {
      const tr = et.createEl("tr");
      tr.createEl("td", { text: new Date(e.time).toLocaleString() });
      tr.createEl("td", { text: e.type.replace(/_/g, " ") });
      tr.createEl("td", { text: e.deviceId ? names.get(e.deviceId) ?? e.deviceId : "-" });
      tr.createEl("td", { text: e.detail });
    }
  }
}
