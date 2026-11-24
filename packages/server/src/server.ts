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
  /** Listen on a port with Bun.serve. */
  listen: (port: number, hostname?: string) => ReturnType<typeof Bun.serve>;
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
    listen: (port, hostname = "0.0.0.0") => {
      const s = Bun.serve({ port, hostname, maxRequestBodySize: ctx.maxBlobBytes + 1024, fetch: (req, srv) => fetch(req, srv.requestIP(req)?.address) });
      stops.push(() => void s.stop(true));
      return s;
    },
    stop: () => {
      for (const s of stops) s();
      ctx.db.close();
    },
  };
}

export { admin };
