// Small dialogs. Each `ask*` function returns a promise that settles when the dialog closes.

import { App, Modal, Setting } from "obsidian";
import type { FirstSyncPreview } from "@yase/core";
import { qrSvg } from "../qr";

/** A modal that resolves once, with `fallback` if closed without an answer. */
abstract class Ask<T> extends Modal {
  private done = false;
  constructor(app: App, private resolve: (v: T) => void, private fallback: T) {
    super(app);
  }
  protected answer(v: T): void {
    if (this.done) return;
    this.done = true;
    this.resolve(v);
    this.close();
  }
  override onClose(): void {
    this.contentEl.empty();
    if (!this.done) {
      this.done = true;
      this.resolve(this.fallback);
    }
  }
}

class PassphraseModal extends Ask<string | null> {
  constructor(app: App, resolve: (v: string | null) => void, private problem: string | null, private mode: "unlock" | "new") {
    super(app, resolve, null);
  }
  override onOpen(): void {
    const { contentEl } = this;
    this.setTitle(this.mode === "new" ? "Choose a passphrase" : "Unlock yase");
    contentEl.createEl("p", {
      text: this.mode === "new"
        ? "This is the first device, so yase creates the vault now. The passphrase unlocks it on other devices. The server never sees it."
        : "Enter the vault passphrase. This device then keeps the key in Obsidian's secret storage.",
    });
    if (this.problem) contentEl.createEl("p", { text: this.problem, cls: "yase-problem" });
    let p1 = "";
    let p2 = "";
    const err = contentEl.createEl("p", { cls: "yase-problem" });
    const submit = () => {
      if (!p1) return void err.setText("Enter the passphrase.");
      if (this.mode === "new" && p1 !== p2) return void err.setText("The passphrases differ.");
      if (this.mode === "new" && p1.length < 8) return void err.setText("Use at least 8 characters.");
      this.answer(p1);
    };
    const field = (name: string, set: (v: string) => void) =>
      new Setting(contentEl).setName(name).addText((t) => {
        t.inputEl.type = "password";
        t.inputEl.autocomplete = "off";
        t.onChange(set);
        t.inputEl.addEventListener("keydown", (e) => e.key === "Enter" && submit());
      });
    field("Passphrase", (v) => (p1 = v));
    if (this.mode === "new") field("Repeat it", (v) => (p2 = v));
    new Setting(contentEl)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.answer(null)))
      .addButton((b) => b.setButtonText(this.mode === "new" ? "Create vault" : "Unlock").setCta().onClick(submit));
  }
}

export const askPassphrase = (app: App, problem: string | null, mode: "unlock" | "new" = "unlock") =>
  new Promise<string | null>((r) => new PassphraseModal(app, r, problem, mode).open());

class ConfirmModal extends Ask<boolean> {
  constructor(app: App, resolve: (v: boolean) => void, private title: string, private lines: string[], private yes: string, private warning: boolean) {
    super(app, resolve, false);
  }
  override onOpen(): void {
    this.setTitle(this.title);
    for (const l of this.lines) this.contentEl.createEl("p", { text: l });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.answer(false)))
      .addButton((b) => {
        b.setButtonText(this.yes).onClick(() => this.answer(true));
        if (this.warning) b.setWarning();
        else b.setCta();
      });
  }
}

export const confirm = (app: App, title: string, lines: string[], yes: string, warning = false) =>
  new Promise<boolean>((r) => new ConfirmModal(app, r, title, lines, yes, warning).open());

const files = (n: number) => `${n} file${n === 1 ? "" : "s"}`;

class ChoiceModal extends Ask<"merge" | "server" | null> {
  constructor(app: App, resolve: (v: "merge" | "server" | null) => void, private preview: FirstSyncPreview | null) {
    super(app, resolve, null);
  }
  override onOpen(): void {
    this.setTitle("This vault already has notes");
    const { contentEl } = this;
    contentEl.createEl("p", { text: "The server has notes from your other devices, and this vault has files too. How should yase start?" });
    const p = this.preview;
    if (p) {
      contentEl.createEl("p", { text: `The server has ${files(p.server)}. This vault has ${files(p.here)}.` });
      const ul = contentEl.createEl("ul");
      ul.createEl("li", { text: `${files(p.same)} the same on both` });
      ul.createEl("li", { text: `${files(p.onlyServer)} only on the server, downloaded either way` });
      ul.createEl("li", { text: `${files(p.onlyHere)} only here` });
      ul.createEl("li", { text: `${files(p.differ)} different on each side` });
      if (p.differ) {
        const d = contentEl.createEl("details");
        d.createEl("summary", { text: p.differ > p.differPaths.length ? `The first ${p.differPaths.length} that differ` : "The ones that differ" });
        d.createEl("pre", { text: p.differPaths.join("\n"), cls: "yase-key" });
      }
    }
    new Setting(contentEl)
      .setName("Merge")
      .setDesc(p && p.differ
        ? `Keep the files here and add the server's. For the ${files(p.differ)} that differ, this vault's version stays and the server's is saved next to it as a conflict copy. Nothing is joined or lost.`
        : "Keep the files here and add the server's. Files that are the same match. Files that differ keep this vault's version, with the server's as a conflict copy.")
      .addButton((b) => b.setButtonText("Merge").setCta().onClick(() => this.answer("merge")));
    new Setting(contentEl)
      .setName("Use the server copy")
      .setDesc(p
        ? `Make this vault match the server. ${files(p.differ + p.onlyHere)} here (${p.differ} that differ, ${p.onlyHere} only here) go to the trash folder (.trash/yase) for 30 days.`
        : "Make this vault match the server. Local files that differ go to the trash folder (.trash/yase).")
      .addButton((b) => b.setButtonText("Use server copy").onClick(() => this.answer("server")));
  }
}

export const askFirstSync = (app: App, preview: FirstSyncPreview | null = null) =>
  new Promise<"merge" | "server" | null>((r) => new ChoiceModal(app, r, preview).open());

class ShowKeyModal extends Ask<void> {
  constructor(app: App, resolve: () => void, private key: string, private intro: string) {
    super(app, resolve, undefined);
  }
  override onOpen(): void {
    this.setTitle("Recovery key");
    const { contentEl } = this;
    contentEl.createEl("p", { text: this.intro });
    contentEl.createEl("pre", { text: this.key, cls: "yase-key" });
    contentEl.createEl("p", { text: "It is shown only now. Write it down or save it in a password manager. If you lose the passphrase, this key is the only way back in." });
    new Setting(contentEl)
      .addButton((b) => b.setButtonText("Copy").onClick(() => void navigator.clipboard?.writeText(this.key)))
      .addButton((b) => b.setButtonText("I saved it").setCta().onClick(() => this.answer()));
  }
}

export const showRecoveryKey = (app: App, key: string, intro = "Vault created. This is its recovery key.") =>
  new Promise<void>((r) => new ShowKeyModal(app, r, key, intro).open());

class TextModal extends Ask<string | null> {
  constructor(app: App, resolve: (v: string | null) => void, private title: string, private fields: { name: string; desc?: string; value?: string }[], private yes: string) {
    super(app, resolve, null);
  }
  override onOpen(): void {
    this.setTitle(this.title);
    const values = this.fields.map((f) => f.value ?? "");
    this.fields.forEach((f, i) => {
      const s = new Setting(this.contentEl).setName(f.name).addText((t) => t.setValue(values[i]!).onChange((v) => (values[i] = v)));
      if (f.desc) s.setDesc(f.desc);
    });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.answer(null)))
      .addButton((b) => b.setButtonText(this.yes).setCta().onClick(() => this.answer(JSON.stringify(values))));
  }
}

/** Ask for one or more text values. null if cancelled. */
export async function askText(app: App, title: string, fields: { name: string; desc?: string; value?: string }[], yes: string): Promise<string[] | null> {
  const r = await new Promise<string | null>((res) => new TextModal(app, res, title, fields, yes).open());
  return r === null ? null : (JSON.parse(r) as string[]);
}

class InviteModal extends Modal {
  private timer: number | null = null;
  constructor(app: App, private link: string, private invite: string, private server: string, private expiresAt: number) {
    super(app);
  }
  override onOpen(): void {
    this.setTitle("Add a device");
    const { contentEl } = this;
    contentEl.createEl("p", { text: "On the new device, install yase, then scan this code with the camera. It opens Obsidian and fills in the server and the device token. You then type the passphrase." });
    const box = contentEl.createDiv({ cls: "yase-qr" });
    box.appendChild(new DOMParser().parseFromString(qrSvg(this.link, 5), "image/svg+xml").documentElement);
    const left = contentEl.createEl("p", { cls: "yase-muted" });
    const tick = () => {
      const s = Math.max(0, Math.round((this.expiresAt - Date.now()) / 1000));
      left.setText(s > 0 ? `One use. Expires in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}.` : "Expired. Close this and make a new one.");
    };
    tick();
    this.timer = window.setInterval(tick, 1000);
    const details = contentEl.createEl("details");
    details.createEl("summary", { text: "No camera?" });
    details.createEl("p", { text: "Run the command \"yase: Set up with an invite\" on the new device and enter these:" });
    details.createEl("pre", { text: `Server: ${this.server}\nInvite: ${this.invite.replace(/(.{5})(?=.)/g, "$1 ")}`, cls: "yase-key" });
    new Setting(contentEl).addButton((b) => b.setButtonText("Copy link").onClick(() => void navigator.clipboard?.writeText(this.link))).addButton((b) => b.setButtonText("Done").setCta().onClick(() => this.close()));
  }
  override onClose(): void {
    if (this.timer !== null) window.clearInterval(this.timer);
    this.contentEl.empty();
  }
}

export const showInvite = (app: App, link: string, invite: string, server: string, expiresAt: number) => new InviteModal(app, link, invite, server, expiresAt).open();
