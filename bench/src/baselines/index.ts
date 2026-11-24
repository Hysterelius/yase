import { createNaive } from "./naive";
import { createTar } from "./tar";
import type { Baseline, BaselineKind, BaselineOptions } from "./types";

export * from "./types";
export { startObjectStore, type ObjectStore } from "./store";
export { createNaive, createTar };

export function createBaseline(kind: BaselineKind, opts: BaselineOptions): Baseline {
  return kind === "naive" ? createNaive(opts) : createTar(opts);
}
