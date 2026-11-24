import { YaseError } from "../errors";

/** A sync would delete or overwrite too many local files. Run again with `allowMassChange`. */
export class MassChangeError extends YaseError {
  constructor(
    readonly deletes: number,
    readonly overwrites: number,
    readonly total: number,
  ) {
    super(`This sync would delete ${deletes} and overwrite ${overwrites} of ${total} files. Run it again and allow mass changes if that is right.`);
  }
}

/** A file system call failed because of the path itself (a file where a folder is needed, a bad name). Fs implementations throw this for such cases. */
export class FsError extends YaseError {}

/** Gave up after repeated head changes or local edits during the sync. Nothing is lost; run again. */
export class SyncRetryError extends YaseError {}

/** A state document is damaged. The engine never guesses, so it stops. */
export class StateError extends YaseError {}

/** The server lost a blob it should have. */
export class BlobLostError extends YaseError {}

/** A file changed between the scan and the upload. The engine rescans. */
export class FileChangedError extends YaseError {}

/** The server has no vault config yet: nobody has created the vault. */
export class VaultNotInitialisedError extends YaseError {
  constructor() {
    super("This vault has not been set up yet");
  }
}

/** No commit with that ID in the server log. */
export class UnknownCommitError extends YaseError {}
