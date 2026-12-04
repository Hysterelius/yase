// Shared contracts. Every package builds against these. See docs/FORMAT.md and docs/SYNC.md.

/** 64 lowercase hex chars (32 bytes). */
export type BlobId = string;
/** 32 lowercase hex chars (16 bytes). */
export type CommitId = string;
/** Vault-relative, "/"-separated, NFC-normalised, no leading "/". */
export type VaultPath = string;

export const FORMAT_VERSION = 1 as const;

export enum BlobKind {
  File = 1,
  Shard = 2,
  Root = 3,
}

export interface KdfParams {
  alg: "argon2id";
  /** Memory in KiB. */
  m: number;
  t: number;
  p: number;
  /** 16 bytes, hex. */
  salt: string;
}

export interface VaultConfig {
  format: 1;
  vaultId: string;
  cipher: "aes-256-gcm";
  chunkSize: number;
  kdf: KdfParams;
  wrappedByPassphrase: string;
  wrappedByRecoveryKey: string;
  check: string;
}

/** One file in a manifest. */
export interface FileEntry {
  /** Data blob IDs in order. Empty for an empty file. */
  b: BlobId[];
  /** Size in bytes. */
  s: number;
  /** Mtime in ms. Informational only. */
  m: number;
}

export interface ShardDoc {
  v: 1;
  files: Record<VaultPath, FileEntry>;
}

export interface RootDoc {
  v: 1;
  parent: CommitId | null;
  device: string;
  time: number;
  /** Shard number ("0".."255") to shard blob ID. */
  shards: Record<string, BlobId>;
}

/** Full file list of a commit, after loading all shards. */
export type Manifest = Map<VaultPath, FileEntry>;

// ---------- File system ----------

export interface FileStat {
  size: number;
  mtime: number;
}

/**
 * Everything core needs from a file system. Paths are VaultPaths relative to the root
 * the implementation was created with. Implementations: CLI (node:fs), plugin (vault
 * adapter), tests (in-memory with fault injection).
 *
 * Each method is one "write boundary" for fault-injection tests.
 */
export interface Fs {
  /** Every file under the root, recursively, including dotfiles. Directories are not listed. */
  list(): Promise<VaultPath[]>;
  stat(path: VaultPath): Promise<FileStat | null>;
  read(path: VaultPath): Promise<Uint8Array>;
  /** Write atomically: temp file then rename. Creates parent folders. */
  write(path: VaultPath, data: Uint8Array): Promise<void>;
  /** Rename atomically. Creates parent folders. Overwrites `to` if present. */
  rename(from: VaultPath, to: VaultPath): Promise<void>;
  remove(path: VaultPath): Promise<void>;
  /** True if "A.md" and "a.md" are the same file here. */
  readonly caseInsensitive: boolean;
  /** True if Windows naming rules apply. */
  readonly windowsNames: boolean;
}

// ---------- Server protocol ----------

export interface Head {
  commitId: CommitId | null;
  rootId: BlobId | null;
}

export interface CommitInfo {
  commitId: CommitId;
  parentId: CommitId | null;
  rootId: BlobId;
  deviceId: string;
  deviceName: string;
  createdAt: number;
}

export type CommitResult =
  | { ok: true; commitId: CommitId }
  | { ok: false; reason: "conflict"; head: Head }
  | { ok: false; reason: "missing"; missing: BlobId[] };

export interface DeviceInfo {
  deviceId: string;
  name: string;
  platform: string;
  version: string;
  firstSeen: number;
  lastSeen: number | null;
  lastIp: string | null;
  lastCommit: CommitId | null;
  baseCommit: CommitId | null;
  revoked: boolean;
}

export interface AuditEvent {
  time: number;
  type: string;
  deviceId: string | null;
  detail: string;
}

export interface ServerStatus {
  liveBytes: number;
  historyBytes: number;
  orphanBytes: number;
  totalBytes: number;
  blobCount: number;
  commitCount: number;
  lastCommitAt: number | null;
  lastGc: { at: number; freedBytes: number; paused: boolean; reason: string | null } | null;
  /** The server's release, such as "0.3.0". Older servers leave it out. */
  serverVersion?: string;
}

/**
 * The HTTP API as a typed interface. The real one wraps fetch or Obsidian's requestUrl.
 * Each method is one "network boundary" for fault-injection tests: it may throw at any
 * point, before or after the server acted.
 */
export interface Transport {
  getConfig(): Promise<{ version: number; config: VaultConfig } | null>;
  putConfig(expectedVersion: number, config: VaultConfig): Promise<{ ok: true; version: number } | { ok: false }>;
  getHead(): Promise<Head>;
  missingBlobs(ids: BlobId[]): Promise<BlobId[]>;
  putBlob(id: BlobId, data: Uint8Array): Promise<void>;
  getBlob(id: BlobId): Promise<Uint8Array>;
  commit(expectedHead: CommitId | null, commitId: CommitId, rootId: BlobId): Promise<CommitResult>;
  log(opts?: { before?: CommitId; limit?: number }): Promise<CommitInfo[]>;
  ack(commitId: CommitId): Promise<void>;
  status(): Promise<ServerStatus>;
  devices(): Promise<{ devices: DeviceInfo[]; events: AuditEvent[] }>;
  createInvite(name: string): Promise<{ invite: string; expiresAt: number }>;
}

/** Thrown by a Transport when the server answers with an unexpected error. */
export class TransportError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "TransportError";
  }
}
