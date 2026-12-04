// Commit: compare-and-swap on the head, then check that everything reachable exists.

// The header module only: the server never loads the sync engine, merge or crypto, which keeps idle memory low.
import { isBlobId, isCommitId } from "@yase/core/src/format/header";
import { BlobKind } from "@yase/core/src/types";
import { HttpError, audit, closure, get, head, run, type Ctx } from "./db";

export type CommitOutcome =
  | { status: 200; commitId: string }
  | { status: 409; head: { commitId: string | null; rootId: string | null } }
  | { status: 422; missing: string[] };

/**
 * `expectedHead` undefined skips the compare (rollback, which reads the head inside the
 * same transaction). One transaction: a failed check leaves the head where it was.
 */
export function applyCommit(
  ctx: Ctx,
  vault: string,
  deviceId: string | null,
  expectedHead: string | null | undefined,
  commitId: string,
  rootId: string,
  auditType: "commit" | "rollback" = "commit",
  detail = commitId,
): CommitOutcome {
  if (!isCommitId(commitId) || !isBlobId(rootId)) throw new HttpError(400, "bad commit or root id");
  if (expectedHead !== undefined && expectedHead !== null && !isCommitId(expectedHead)) throw new HttpError(400, "bad expectedHead");
  return ctx.db
    .transaction((): CommitOutcome => {
      const h = head(ctx, vault);
      const prior = get<{ parent_id: string | null; root_id: string; device_id: string | null }>(
        ctx, "SELECT parent_id, root_id, device_id FROM commits WHERE vault=? AND commit_id=?", vault, commitId);
      // A retry of a commit that already landed (the answer was lost) gets the same answer.
      if (prior && expectedHead !== undefined && prior.parent_id === expectedHead && prior.root_id === rootId && prior.device_id === deviceId)
        return { status: 200, commitId };
      if (expectedHead !== undefined && h.commitId !== expectedHead) return { status: 409, head: h };
      if (prior || get(ctx, "SELECT 1 AS x FROM commits WHERE commit_id=?", commitId)) throw new HttpError(400, "commit id already used");
      const root = get<{ kind: number }>(ctx, "SELECT kind FROM blobs WHERE vault=? AND id=?", vault, rootId);
      if (!root) return { status: 422, missing: [rootId] };
      if (root.kind !== BlobKind.Root) throw new HttpError(400, "root blob is not a root");
      const missing = closure(ctx, vault, [rootId], true, 1000);
      if (missing.length) return { status: 422, missing };

      run(ctx, "INSERT INTO commits (commit_id, vault, parent_id, root_id, device_id, created_at) VALUES (?,?,?,?,?,?)", commitId, vault, h.commitId, rootId, deviceId, ctx.clock());
      run(ctx, "INSERT INTO heads (vault, commit_id, root_id) VALUES (?,?,?) ON CONFLICT(vault) DO UPDATE SET commit_id=excluded.commit_id, root_id=excluded.root_id", vault, commitId, rootId);
      if (deviceId) run(ctx, "UPDATE devices SET last_commit=?1, base_commit=?1 WHERE id=?2", commitId, deviceId);
      audit(ctx, vault, auditType, deviceId, detail);
      return { status: 200, commitId };
    })
    .immediate();
}
