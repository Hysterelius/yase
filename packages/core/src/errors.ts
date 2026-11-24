// Typed errors. Callers match on the class, never on the message.

export class YaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** The passphrase did not unwrap the master key. Fails at once, before any blob is touched. */
export class WrongPassphraseError extends YaseError {
  constructor() {
    super("Wrong passphrase");
  }
}

/** A new vault or a new passphrase needs a non-empty passphrase. */
export class EmptyPassphraseError extends YaseError {
  constructor() {
    super("The passphrase cannot be empty");
  }
}

export class WrongRecoveryKeyError extends YaseError {
  constructor() {
    super("Wrong recovery key");
  }
}

/** The recovery key text is not 52 base32 characters. */
export class RecoveryKeyFormatError extends YaseError {}

/** The vault config is malformed, out of bounds or damaged. */
export class InvalidConfigError extends YaseError {}

/** The vault config uses a format version this build cannot read. */
export class UnsupportedFormatError extends YaseError {}

/** The bytes are not a well-formed blob (bad magic, short, bad refs). */
export class BlobFormatError extends YaseError {}

/** The AEAD check failed: wrong key, or the blob was changed. */
export class BlobTamperedError extends YaseError {
  constructor(message = "Blob failed authentication") {
    super(message);
  }
}

/** The blob decrypted, but its ID is not the one that was expected or recomputed. */
export class BlobIdMismatchError extends YaseError {}

/** A shard or root document is malformed. */
export class ManifestError extends YaseError {}
