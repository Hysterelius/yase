import * as admin from "./admin";
import { openCtx, type Ctx, type Options } from "./db";
import { scheduleGc } from "./gc";
import { createHandler } from "./http";

export interface Server {
  /** Handle one request. `ip` is the socket address, used for audit and last IP. */
  fetch: (req: Request, ip?: string) => Promise<Response>;
  stop: () => void;
  db: Ctx["db"];
  ctx: Ctx;
  /** Start the daily GC at `hour` local time. */
  scheduleGc: (hour: number) => void;
  /** Listen on a port with Bun.serve. With `tls`, also serve HTTP/2 and, unless turned off, HTTP/3. */
  listen: (port: number, hostname?: string, tls?: ListenTls) => ReturnType<typeof Bun.serve>;
}

export interface ListenTls {
  /** PEM certificate chain. */
  cert: string;
  /** PEM private key. */
  key: string;
  /** Also listen for HTTP/3 (QUIC) on the same port, over UDP. */
  http3: boolean;
}

export function createServer(opts: Options): Server {
  const ctx = openCtx(opts);
  const fetch = createHandler(ctx);
  const stops: (() => void)[] = [];
  return {
    fetch,
    ctx,
    db: ctx.db,
    scheduleGc: (hour) => void stops.push(scheduleGc(ctx, hour)),
    listen: (port, hostname = "0.0.0.0", tls) => {
      // Idle should cost nothing. Startup and each burst of requests leave garbage, and the engine keeps
      // waking to collect it. One full collection 30 s after start or after the last request lets the
      // process sleep. Measured: 0 CPU ticks over 30 s once settled. No timer runs while idle.
      let settle: ReturnType<typeof setTimeout> | undefined;
      const arm = () => {
        if (settle) settle.refresh();
        else (settle = setTimeout(() => Bun.gc(true), 30_000)).unref();
      };
      arm();
      const s = Bun.serve({
        port,
        hostname,
        maxRequestBodySize: ctx.maxBlobBytes + 1024,
        ...(tls ? { tls: { cert: tls.cert, key: tls.key }, http2: true, http3: tls.http3 } : {}),
        fetch: (req, srv) => {
          arm();
          return fetch(req, srv.requestIP(req)?.address);
        },
      });
      stops.push(() => {
        clearTimeout(settle);
        void s.stop(true);
      });
      return s;
    },
    stop: () => {
      for (const s of stops) s();
      ctx.db.close();
    },
  };
}

export { admin };
