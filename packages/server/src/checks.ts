// Setup checks, shared by the CLI warnings and the /status-internal page.
// The page is public, so it says only pass or fail: no paths, addresses, names, counts or versions.

import { accessSync, constants } from "node:fs";
import { join } from "node:path";
import type { Ctx } from "./db";

/** Problems with the address that goes into setup links. Devices send their token to it. */
export function publicUrlWarnings(value: string | undefined): string[] {
  if (!value) return ["YASE_PUBLIC_URL is not set, so setup links point at localhost. Set it to the address devices use."];
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return [`YASE_PUBLIC_URL is not a URL: ${value}`];
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) || u.hostname.endsWith(".ts.net");
  if (u.protocol === "http:" && !local) return ["YASE_PUBLIC_URL uses http, so device tokens cross the network in the clear. Use https."];
  if (u.protocol !== "http:" && u.protocol !== "https:") return [`YASE_PUBLIC_URL must be http or https: ${value}`];
  return [];
}

export interface Check {
  ok: boolean;
  /** What was checked, in a few words. */
  name: string;
  /** Shown when the check fails. Generic: never a value from the server. */
  fix: string;
}

const hostOf = (u: string | undefined) => {
  try {
    return u ? new URL(u).host.toLowerCase() : null;
  } catch {
    return null;
  }
};

/** Run the checks for one request to the status page. */
export function setupChecks(ctx: Ctx, req: Request, url: URL): Check[] {
  const h = (n: string) => req.headers.get(n);
  const writable = (() => {
    try {
      accessSync(ctx.dataDir, constants.W_OK);
      accessSync(join(ctx.dataDir, "blobs"), constants.W_OK);
      ctx.db.query("SELECT 1").get();
      return true;
    } catch {
      return false;
    }
  })();
  const hasVault = !!ctx.db.query("SELECT 1 AS x FROM vaults LIMIT 1").get();
  const pub = ctx.publicUrl;
  const pubHost = hostOf(pub);
  // Behind a proxy, Host may be the inner address. Proxies that rewrite it send the outer one in X-Forwarded-Host.
  const seenHost = (ctx.trustProxy && h("x-forwarded-host")?.split(",")[0]?.trim()) || url.host;
  const viaCloudflare = h("cf-connecting-ip") !== null;
  const viaProxy = viaCloudflare || h("x-forwarded-for") !== null;
  const forwardedHttps = h("x-forwarded-proto")?.split(",")[0]?.trim() === "https" || /"scheme":"https"/.test(h("cf-visitor") ?? "");
  const https = url.protocol === "https:" || (!!ctx.trustProxy && forwardedHttps);
  const local = (host: string | null) => !!host && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$|\.ts\.net(:\d+)?$/.test(host);

  const checks: Check[] = [
    { ok: writable, name: "The data folder and database can be written", fix: "Make the data folder writable by the user yase runs as. With Docker: chown 1000:1000 on the folder." },
    { ok: publicUrlWarnings(pub).length === 0, name: "YASE_PUBLIC_URL is set to an http or https address", fix: "Set YASE_PUBLIC_URL to the full address devices use, such as https://yase.example.com." },
    { ok: !!pubHost && pubHost === seenHost.toLowerCase(), name: "You reached this page at the address in YASE_PUBLIC_URL", fix: "Setup links point somewhere else. Set YASE_PUBLIC_URL to the address in your browser's address bar, without /status-internal." },
    { ok: https || local(seenHost), name: "This page came over HTTPS", fix: "Put yase behind HTTPS (Cloudflare, Caddy, Tailscale or YASE_TLS_CERT). If a proxy already does HTTPS, set TRUST_PROXY." },
  ];
  if (ctx.trustProxy === "cloudflare")
    checks.push({ ok: viaCloudflare, name: "TRUST_PROXY=cloudflare and this request came through Cloudflare", fix: "Reach yase through Cloudflare, or remove TRUST_PROXY." });
  else if (ctx.trustProxy)
    checks.push({ ok: h("x-forwarded-for") !== null, name: "TRUST_PROXY is set and this request came through a proxy", fix: "Reach yase through your proxy, or remove TRUST_PROXY." });
  else if (viaProxy)
    checks.push({ ok: false, name: "TRUST_PROXY matches the proxy in front", fix: viaCloudflare ? "This request came through Cloudflare. Set TRUST_PROXY=cloudflare." : "This request came through a proxy. Set TRUST_PROXY=1." });
  checks.push({ ok: hasVault, name: "A vault has been made", fix: "Run the admin command vault create <name>." });
  return checks;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function statusPage(checks: Check[]): string {
  const ready = checks.every((c) => c.ok);
  const rows = checks
    .map((c) => `<li>${c.ok ? "OK" : "<b>No</b>"}: ${esc(c.name)}${c.ok ? "" : `<br>${esc(c.fix)}`}</li>`)
    .join("\n");
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="robots" content="noindex"><meta name="viewport" content="width=device-width"><title>yase status</title></head>
<body>
<h1>${ready ? "yase is ready" : "yase is not ready yet"}</h1>
<ul>
${rows}
</ul>
<p>Run yase-server with no command for the admin commands.</p>
</body>
</html>
`;
}
