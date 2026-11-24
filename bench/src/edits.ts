// Seeded random edits for the storage growth scenario: edit a note, add an
// image, rename, delete. The same store state and seed give the same edits.

import { makeImage, sentence, wikilink, type TextContext } from "./generate";
import { Rng } from "./rng";
import type { VaultStore } from "./vaultstore";

export type EditOp =
  | { op: "edit"; path: string }
  | { op: "add-image"; path: string; bytes: number }
  | { op: "rename"; from: string; to: string }
  | { op: "delete"; path: string };

export interface EditOptions {
  /** Operation weights. Default: 70% edit, 10% add image, 10% rename, 10% delete. */
  weights?: { edit: number; addImage: number; rename: number; delete: number };
  imageMinBytes?: number;
  imageMaxBytes?: number;
}

const dec = new TextDecoder();
const enc = new TextEncoder();

const isNote = (p: string): boolean => p.endsWith(".md") && !p.startsWith(".obsidian/");

function editText(rng: Rng, text: string, names: string[]): string {
  const ctx: TextContext = { names, linkRate: 0.1 };
  const lines = text.split("\n");
  const r = rng.float();
  if (r < 0.45 || lines.length < 4) return text.replace(/\n*$/, "\n") + `\n${sentence(rng, ctx)} ${sentence(rng, ctx)}\n`;
  if (r < 0.75) {
    const i = rng.int(Math.min(2, lines.length - 1), lines.length - 1);
    lines[i] = sentence(rng, ctx);
    return lines.join("\n");
  }
  if (r < 0.9) {
    lines.splice(rng.int(1, lines.length - 1), 0, `- [ ] ${sentence(rng, ctx)}`);
    return lines.join("\n");
  }
  lines.splice(rng.int(1, lines.length - 1), 0, `See ${wikilink(rng, names)}.`);
  return lines.join("\n");
}

/** Apply `n` seeded random edits. Returns what it did, in order. */
export function applyRandomEdits(store: VaultStore, n: number, seed: number, opts: EditOptions = {}): EditOp[] {
  const w = opts.weights ?? { edit: 70, addImage: 10, rename: 10, delete: 10 };
  const total = w.edit + w.addImage + w.rename + w.delete;
  const minImg = opts.imageMinBytes ?? 100 * 1024;
  const maxImg = opts.imageMaxBytes ?? 5 * 1024 * 1024;
  const rng = new Rng(seed ^ 0x5eed);
  const notes = store.list().filter(isNote);
  const names = notes.map((p) => p.slice(p.lastIndexOf("/") + 1, -3));
  const log: EditOp[] = [];
  let counter = 0;

  for (let i = 0; i < n; i++) {
    let x = rng.float() * total;
    let kind: "edit" | "add" | "rename" | "delete";
    if ((x -= w.edit) < 0) kind = "edit";
    else if ((x -= w.addImage) < 0) kind = "add";
    else if ((x -= w.rename) < 0) kind = "rename";
    else kind = "delete";
    if (notes.length === 0 && kind !== "add") kind = "add";

    if (kind === "edit") {
      const path = notes[rng.int(0, notes.length - 1)]!;
      store.write(path, enc.encode(editText(rng, dec.decode(store.read(path)), names)));
      log.push({ op: "edit", path });
    } else if (kind === "add") {
      const bytes = rng.int(minImg, maxImg);
      const fmt = rng.chance(0.7) ? "png" : "jpg";
      const path = `attachments/edit-${seed}-${i}-${counter++}.${fmt}`;
      store.write(path, makeImage(Rng.for(seed, "edit-image", i), bytes, fmt));
      log.push({ op: "add-image", path, bytes });
    } else if (kind === "rename") {
      const idx = rng.int(0, notes.length - 1);
      const from = notes[idx]!;
      const dir = from.includes("/") ? from.slice(0, from.lastIndexOf("/") + 1) : "";
      const to = `${dir}Renamed ${seed}-${i}.md`;
      store.rename(from, to);
      notes[idx] = to;
      log.push({ op: "rename", from, to });
    } else {
      const idx = rng.int(0, notes.length - 1);
      const path = notes[idx]!;
      store.remove(path);
      notes.splice(idx, 1);
      log.push({ op: "delete", path });
    }
  }
  return log;
}
