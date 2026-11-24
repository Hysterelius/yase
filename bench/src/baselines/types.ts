// Baselines to compare yase against. Both talk to a plain object store over
// HTTP (see store.ts). Point `baseUrl` at the throttling proxy and the same
// metrics hooks (wall, CPU, RSS, bytes, requests) apply as for yase.

export type BaselineKind = "naive" | "tar";

export interface BaselineOptions {
  /** Object store URL, usually the throttling proxy in front of it. */
  baseUrl: string;
  /** 32-byte AES-256-GCM key. */
  key: Uint8Array;
  /** Parallel requests. Default 8. */
  concurrency?: number;
  /** Where the naive baseline keeps its record of what it uploaded. Memory only when unset. */
  stateFile?: string;
}

export interface BaselineStats {
  filesScanned: number;
  filesHashed: number;
  filesUploaded: number;
  filesDeleted: number;
  filesDownloaded: number;
  /** Plain bytes of the files moved. Wire bytes come from the proxy. */
  contentBytes: number;
}

export const emptyStats = (): BaselineStats => ({ filesScanned: 0, filesHashed: 0, filesUploaded: 0, filesDeleted: 0, filesDownloaded: 0, contentBytes: 0 });

export interface Baseline {
  readonly kind: BaselineKind;
  /** First upload of a vault to an empty store. */
  upload(vaultDir: string): Promise<BaselineStats>;
  /** Fresh device: fetch everything into an empty folder. */
  download(destDir: string): Promise<BaselineStats>;
  /** Push changes made since the last upload or sync. */
  sync(vaultDir: string): Promise<BaselineStats>;
}
