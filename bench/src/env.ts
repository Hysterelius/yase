// Describes the machine and build a result came from.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { cpus, platform } from "node:os";
import { join } from "node:path";

export interface Environment {
  /** CPU family only, like "AMD Ryzen". The exact model is not recorded. */
  cpu: string;
  /** Physical cores when known, else logical. */
  cores: number;
  /** OS name only, like "Linux". No kernel or distro version. */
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

/** A coarse CPU family, so results do not record the exact machine. */
export function cpuFamily(model: string): string {
  for (const [re, name] of [[/ryzen/i, "AMD Ryzen"], [/epyc/i, "AMD EPYC"], [/\bamd\b/i, "AMD"], [/xeon/i, "Intel Xeon"], [/intel/i, "Intel"], [/apple/i, "Apple silicon"]] as const) {
    if (re.test(model)) return name;
  }
  return "unknown CPU";
}

function physicalCores(logical: number): number {
  try {
    const m = /^cpu cores\s*:\s*(\d+)/m.exec(readFileSync("/proc/cpuinfo", "utf8"));
    if (m) return Number(m[1]);
  } catch {}
  return logical;
}

const OS_NAMES: Record<string, string> = { linux: "Linux", darwin: "macOS", win32: "Windows" };

export function captureEnvironment(now: Date = new Date()): Environment {
  const c = cpus();
  const status = git(["status", "--porcelain", "--", ".", ":(exclude)bench/results", ":(exclude)README.md"]);
  return {
    cpu: cpuFamily(c[0]?.model ?? ""),
    cores: physicalCores(c.length),
    os: OS_NAMES[platform()] ?? platform(),
    bun: Bun.version,
    commit: git(["rev-parse", "HEAD"]) ?? "unknown",
    dirty: status === null ? true : status.length > 0,
    date: now.toISOString(),
  };
}
