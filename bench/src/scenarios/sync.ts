// Scenarios 1 to 7: upload, download, no-op and local changes.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { makeImage } from "../generate";
import type { ScenarioId } from "../results";
import { FsStore } from "../vaultstore";
import { addDevice, type Device } from "../yase";
import { appendLine, notes, prepare, rngFor, spread, type Prepared } from "./common";
import type { Extras, Scenario, ScenarioContext } from "./index";

const both = ["naive", "tar"] as const;

export const initialUpload: Scenario<Prepared> = {
  id: 1,
  title: "Initial upload",
  baselines: both,
  setup: (ctx) => prepare(ctx, { sync: false }),
  async run(_ctx, st) {
    if (st.kind === "baseline") return void (await st.b.upload(st.dir));
    const r = await st.a.engine.sync();
    return { files: r.uploaded.files, blobs: r.uploaded.blobs };
  },
  async teardown() {},
};

type DownloadState = { p: Prepared; dest: string; b?: Device };

export const initialDownload: Scenario<DownloadState> = {
  id: 2,
  title: "Initial download, fresh device",
  baselines: both,
  async setup(ctx) {
    const p = await prepare(ctx, { sync: true });
    const dest = join(ctx.workDir, "b");
    mkdirSync(dest, { recursive: true });
    if (p.kind === "baseline") return { p, dest };
    const { device } = await addDevice(p.server.yase!, p.server.url, dest, "bench-b", p.secret);
    return { p, dest, b: device };
  },
  async run(_ctx, st) {
    if (st.p.kind === "baseline") return void (await st.p.b.download(st.dest));
    const r = await st.b!.engine.sync();
    return { files: r.downloaded.files };
  },
  async teardown() {},
};

/** A synced vault, then `change` (not timed), then one timed sync. */
function changeScenario(id: ScenarioId, title: string, change: (ctx: ScenarioContext, dir: string) => void): Scenario<Prepared> {
  return {
    id,
    title,
    baselines: both,
    async setup(ctx) {
      const p = await prepare(ctx, { sync: true });
      change(ctx, p.dir);
      return p;
    },
    async run(_ctx, st): Promise<Extras | void> {
      if (st.kind === "baseline") return void (await st.b.sync(st.dir));
      const r = await st.a.engine.sync({ allowMassChange: true });
      return { filesUp: r.uploaded.files, hashed: r.hashed };
    },
    async teardown() {},
  };
}

export const noop = changeScenario(3, "No-op sync", () => {});

export const oneNote = changeScenario(4, "One note edited", (ctx, dir) => {
  const list = notes(dir);
  appendLine(dir, list[Math.floor(list.length / 2)]!, `Edited in run ${ctx.run}.`);
});

export const hundredNotes = changeScenario(5, "100 notes edited", (ctx, dir) => {
  for (const p of spread(notes(dir), 100)) appendLine(dir, p, `Edited in run ${ctx.run}.`);
});

export const bigImage = changeScenario(6, "One 5 MB image added", (ctx, dir) => {
  new FsStore(dir).write(`attachments/bench-added-${ctx.run}.png`, makeImage(rngFor(ctx, "image"), 5 * 1024 * 1024, "png"));
});

export const renames = changeScenario(7, "Rename 500 files", (_ctx, dir) => {
  const s = new FsStore(dir);
  for (const p of spread(notes(dir), 500)) s.rename(p, `Archive/${p}`);
});
