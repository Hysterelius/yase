// HTTP client for the core Transport interface.

import {
  TransportError,
  type AuditEvent, type BlobId, type CommitId, type CommitInfo, type CommitResult, type DeviceInfo, type Head,
  type ServerStatus, type Transport, type VaultConfig,
} from "@yase/core";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
const trim = (u: string) => u.replace(/\/+$/, "");

async function fail(res: Response): Promise<never> {
  let msg = res.statusText;
  try {
    msg = ((await res.json()) as { error?: string }).error ?? msg;
  } catch {}
  throw new TransportError(`${res.status}: ${msg}`, res.status);
}

export class HttpTransport implements Transport {
  private base: string;
  private f: Fetch;
  constructor(
    baseUrl: string,
    private token: string,
    private opts: { platform: string; version: string; fetch?: Fetch },
  ) {
    this.base = trim(baseUrl);
    this.f = opts.fetch ?? ((u, i) => fetch(u, i));
  }

  private req(method: string, path: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
      "x-yase-platform": this.opts.platform,
      "x-yase-version": this.opts.version,
    };
    let payload: BodyInit | null = null;
    if (body instanceof Uint8Array) {
      headers["content-type"] = "application/octet-stream";
      payload = body as BodyInit;
    } else if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    return this.f(this.base + path, { method, headers, body: payload });
  }

  private async ok<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.req(method, path, body);
    if (!res.ok) return fail(res);
    return (await res.json()) as T;
  }

  async getConfig() {
    const res = await this.req("GET", "/v1/config");
    if (res.status === 404) return null;
    if (!res.ok) return fail(res);
    return (await res.json()) as { version: number; config: VaultConfig };
  }
  async putConfig(expectedVersion: number, config: VaultConfig) {
    const res = await this.req("PUT", "/v1/config", { expectedVersion, config });
    if (res.status === 409) return { ok: false as const };
    if (!res.ok) return fail(res);
    return { ok: true as const, version: ((await res.json()) as { version: number }).version };
  }
  getHead(): Promise<Head> {
    return this.ok("GET", "/v1/head");
  }
  async missingBlobs(ids: BlobId[]): Promise<BlobId[]> {
    const out: BlobId[] = [];
    for (let i = 0; i < ids.length || i === 0; i += 10_000) {
      const r = await this.ok<{ missing: BlobId[] }>("POST", "/v1/blobs/missing", { ids: ids.slice(i, i + 10_000) });
      out.push(...r.missing);
    }
    return out;
  }
  async putBlob(id: BlobId, data: Uint8Array): Promise<void> {
    const res = await this.req("PUT", `/v1/blobs/${id}`, data);
    if (!res.ok) await fail(res);
  }
  async getBlob(id: BlobId): Promise<Uint8Array> {
    const res = await this.req("GET", `/v1/blobs/${id}`);
    if (!res.ok) return fail(res);
    return new Uint8Array(await res.arrayBuffer());
  }
  async commit(expectedHead: CommitId | null, commitId: CommitId, rootId: BlobId): Promise<CommitResult> {
    const res = await this.req("POST", "/v1/commit", { expectedHead, commitId, rootId });
    if (res.status === 200) return { ok: true, commitId };
    if (res.status === 409) return { ok: false, reason: "conflict", head: ((await res.json()) as { head: Head }).head };
    if (res.status === 422) return { ok: false, reason: "missing", missing: ((await res.json()) as { missing: BlobId[] }).missing };
    return fail(res);
  }
  async log(opts: { before?: CommitId; limit?: number } = {}): Promise<CommitInfo[]> {
    const q = new URLSearchParams();
    if (opts.before) q.set("before", opts.before);
    if (opts.limit) q.set("limit", String(opts.limit));
    return (await this.ok<{ commits: CommitInfo[] }>("GET", `/v1/log?${q}`)).commits;
  }
  async ack(commitId: CommitId): Promise<void> {
    const res = await this.req("POST", "/v1/ack", { commitId });
    if (!res.ok) await fail(res);
  }
  async renameDevice(name: string): Promise<void> {
    const res = await this.req("PUT", "/v1/device", { name });
    if (!res.ok) await fail(res);
  }
  status(): Promise<ServerStatus> {
    return this.ok("GET", "/v1/status");
  }
  devices(): Promise<{ devices: DeviceInfo[]; events: AuditEvent[] }> {
    return this.ok("GET", "/v1/devices");
  }
  createInvite(name: string): Promise<{ invite: string; expiresAt: number }> {
    return this.ok("POST", "/v1/invites", { name });
  }
}

export async function redeemInvite(
  baseUrl: string, invite: string, platform: string, version: string, f: Fetch = (u, i) => fetch(u, i),
): Promise<{ token: string; deviceId: string; vaultId: string }> {
  const res = await f(`${trim(baseUrl)}/v1/invites/redeem`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ invite, platform, version }),
  });
  if (!res.ok) return fail(res);
  return (await res.json()) as { token: string; deviceId: string; vaultId: string };
}
