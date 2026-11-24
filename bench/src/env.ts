// Describes the machine and build a result came from.

import { spawnSync } from "node:child_process";
import { cpus, platform, release, totalmem } from "node:os";
import { join } from "node:path";

export interface Environment {
  cpu: string;
  cores: number;
  ramBytes: number;
  os: string;
  bun: string;
  commit: string;
  dirty: boolean;
  /** ISO 8601, UTC. */
  date: string;
}

export const REPO_ROOT = join(import.meta.dir, "..", "..");

function git(args: string[]): string | null {
  try {
    const r = spawnSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : null;
  } catch {
    return null;
  }
}

export function captureEnvironment(now: Date = new Date()): Environment {
  const c = cpus();
  const status = git(["status", "--porcelain", "--", ".", ":(exclude)bench/results", ":(exclude)README.md"]);
  return {
    cpu: c[0]?.model.trim() ?? "unknown",
    cores: c.length,
    ramBytes: totalmem(),
    os: `${platform()} ${release()}`,
    bun: Bun.version,
    commit: git(["rev-parse", "HEAD"]) ?? "unknown",
    dirty: status === null ? true : status.length > 0,
    date: now.toISOString(),
  };
}
