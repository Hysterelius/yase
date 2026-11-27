// Scenario 11: server storage after 1,000 seeded random edits, each synced, then
// garbage collection with the server clock moved past the retention window.

import { runGc } from "@yase/server";
import { applyRandomEdits } from "../edits";
import { FsStore } from "../vaultstore";
import { isStatePath } from "../yase";
import { prepare, type Prepared } from "./common";
import type { Scenario } from "./index";

export const EDITS = 1000;
const DAY = 86_400_000;

export const storage: Scenario<Prepared> = {
  id: 11,
  title: "Server storage growth over 1,000 edits",
  setup: (ctx) => prepare(ctx, { sync: true }),
  async run(ctx, st) {
    if (st.kind !== "yase") throw new Error("this scenario has no baseline");
    const store = new FsStore(st.dir);
    for (let i = 0; i < EDITS; i++) {
      applyRandomEdits(store, 1, ctx.seed * 100_000 + i);
      await st.a.engine.sync({ allowMassChange: true });
    }
    const before = await st.a.transport.status();
    const y = st.server.yase!;
    // Past the 90 day daily tier: only one commit a month is kept, and the 24 hour grace is over.
    y.clockOffset.ms = 120 * DAY;
    const gc = runGc(y.server.ctx, y.vault);
    const after = await st.a.transport.status();
    let raw = 0;
    for (const p of store.list()) if (!isStatePath(p)) raw += store.read(p).length;
    return {
      edits: EDITS,
      rawVaultBytes: raw,
      liveBytes: before.liveBytes,
      historyBytes: before.historyBytes,
      totalBeforeGcBytes: before.totalBytes,
      totalAfterGcBytes: after.totalBytes,
      gcPaused: gc.paused,
    };
  },
  async teardown() {},
};
