// Public types of the sync engine. See docs/SYNC.md.

import type { VaultKeys } from "../crypto/keys";
import type { RandomBytes } from "../bytes";
import type { BlobId, CommitId, FileEntry, Fs, Transport, VaultConfig, VaultPath } from "../types";

/** Small JSON documents kept outside the synced files. Each write is atomic: old or new, never half. */
export type StateName = "base" | "scan-cache" | "pending" | "config" | "ack";

export interface StateStore {
  read(name: StateName): Promise<unknown | null>;
  write(name: StateName, value: unknown): Promise<void>;
  delete(name: StateName): Promise<void>;
}

/** The last commit this device fully synced, and its file list. */
export interface BaseState {
  v: 1;
  commitId: CommitId | null;
  rootId: BlobId | null;
  /** Shard number to shard blob ID of the base root. */
  shards: Record<string, BlobId>;
  /** The complete manifest of the base commit, including paths that are not on this device. */
  files: Record<VaultPath, FileEntry>;
  /** Paths in `files` that this device does not hold (case clash, Windows name, too large). Their absence is not a delete. */
  notLocal: VaultPath[];
}

export interface ScanCacheState {
  v: 1;
  files: Record<VaultPath, { s: number; m: number; b: BlobId[] }>;
}

/** One planned local change. `entry: null` is a delete. */
export interface PlannedWrite {
  path: VaultPath;
  entry: FileEntry | null;
  /** Blob IDs the file had when scanned. `null`: the file did not exist. */
  expect: BlobId[] | null;
}

export interface PendingState {
  v: 1;
  /** "commit": we sent a commit. "pull": only the remote moved, `commitId` is the head we adopt. */
  kind: "commit" | "pull";
  commitId: CommitId | null;
  parent: CommitId | null;
  newBase: BaseState;
  writes: PlannedWrite[];
  /** Conflict copies this commit adds, for the result. */
  conflicts: VaultPath[];
}

export type SyncPhase = "recover" | "head" | "scan" | "load" | "merge" | "upload" | "commit" | "apply" | "finish";

export type SyncEvent =
  | { type: "phase"; phase: SyncPhase }
  | { type: "progress"; phase: SyncPhase; done: number; total: number; bytes: number }
  | { type: "warning"; message: string };

export interface SyncContext {
  fs: Fs;
  transport: Transport;
  state: StateStore;
  keys: VaultKeys;
  config: VaultConfig;
  /** Shown in conflict copy names and recorded in commits. */
  device: string;
  /** Injected clock, ms since 1970. Used for conflict names, trash dates and commit times, never for decisions. */
  clock: () => number;
  random?: RandomBytes;
  /** Extra skip rule on top of the fixed list (the CLI hides its own state folder this way). */
  skip?: (path: VaultPath) => boolean;
  onEvent?: (e: SyncEvent) => void;
  /** Parallel uploads and downloads. Default 4. */
  concurrency?: number;
  /** Files larger than this are skipped with a warning. Default 1 GiB. */
  maxFileBytes?: number;
  /** Tries before giving up on a commit (409 loop). Default 5. */
  maxAttempts?: number;
  /** Waits between network retries. Tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
}

export interface SyncOptions {
  /** Rehash every file instead of trusting size and mtime. */
  full?: boolean;
  /** First sync on a device with files and no base. Default "merge". */
  first?: "merge" | "server";
  allowMassChange?: boolean;
}

export interface Transfer {
  files: number;
  blobs: number;
  bytes: number;
}

export interface SyncResult {
  /** The commit this run made, or null if it made none. */
  commitId: CommitId | null;
  /** The base after this run. */
  baseCommitId: CommitId | null;
  uploaded: Transfer;
  downloaded: Transfer;
  /** Paths of conflict copies made by this run. */
  conflicts: VaultPath[];
  warnings: string[];
  /** True if a file under `.obsidian/` changed on this device. */
  changedSettings: boolean;
  /** Local files written or deleted by this run. */
  written: number;
  deleted: number;
  /** Transport calls made. */
  requests: number;
  /** Files hashed (not skipped by the scan cache). */
  hashed: number;
}

export interface SyncStatus {
  baseCommitId: CommitId | null;
  headCommitId: CommitId | null;
  /** The server has a commit this device has not pulled. */
  behind: boolean;
  /** An unfinished sync is waiting to be recovered. */
  pending: boolean;
  /** Local changes since the base, by path. */
  local: { added: VaultPath[]; changed: VaultPath[]; deleted: VaultPath[] };
  /** Paths on the server that this device does not hold. */
  notLocal: VaultPath[];
}
