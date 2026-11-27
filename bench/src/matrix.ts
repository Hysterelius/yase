// The stated bench matrix: what `bun run bench` runs with no selection flags.
// Cells left out of a full run say "not run" and why. They are never left blank.

import type { BaselineKind } from "./baselines/types";
import type { ProfileName } from "./generate";
import type { NetId } from "./proxy";
import type { ScenarioId } from "./results";

export type Cell =
  | { scenario: ScenarioId; vault: ProfileName | null; net: NetId; runs: number; baselines?: readonly BaselineKind[]; skipReason?: string }
  | { scenario: ScenarioId; vault: ProfileName | null; net: NetId | null; notRun: string };

const TAR_SLOW = "skipped: the tar baseline uploads the whole vault on every sync, which takes many minutes per run on this profile";
const MOBILE_UPLOAD = "skipped: a whole-vault transfer takes minutes per run at 3 Mbit/s; see LAN and good mobile";
const LARGE = "skipped: the large vault (1.5 GiB) takes too long per run for this matrix";
const ids = (...xs: ScenarioId[]) => xs;

function cells(vault: ProfileName, net: NetId, scenarios: ScenarioId[], runs: number, extra: Partial<Extract<Cell, { runs: number }>> = {}): Cell[] {
  return scenarios.map((scenario) => ({ scenario, vault, net, runs, ...extra }));
}

const skip = (vault: ProfileName | null, net: NetId | null, scenarios: ScenarioId[], notRun: string): Cell[] => scenarios.map((scenario) => ({ scenario, vault, net, notRun }));

// Setup comes from snapshots (see snapshot.ts), so a run costs about what it measures.
// Whole-vault transfers of the medium vault run once: each takes a minute or more by itself.
export const MATRIX: readonly Cell[] = [
  // LAN
  ...cells("small", "lan", ids(1, 2, 3, 4, 5, 6, 7, 8, 10), 5),
  ...cells("medium", "lan", ids(1, 2), 1),
  ...cells("medium", "lan", ids(3, 4, 5, 6, 7, 8, 9, 10), 3),
  ...skip("large", "lan", ids(1, 2, 3, 4, 5, 6, 7, 8, 9, 10), LARGE),
  // Good mobile
  ...cells("small", "good", ids(1, 2, 3, 4, 5, 6, 7, 8, 10), 3),
  ...cells("medium", "good", ids(3, 4, 5), 3, { baselines: ["naive"], skipReason: TAR_SLOW }),
  ...cells("medium", "good", ids(9), 3),
  // Bad mobile
  ...skip("small", "bad", ids(1, 2), MOBILE_UPLOAD),
  ...cells("small", "bad", ids(3, 4, 5, 6, 7, 8, 10), 3),
  ...cells("medium", "bad", ids(3, 4), 3, { baselines: ["naive"], skipReason: TAR_SLOW }),
  ...cells("medium", "bad", ids(9), 3),
  // Storage and crypto
  ...cells("small", "lan", ids(11), 1),
  ...cells("small", "lan", ids(12), 1),
];
