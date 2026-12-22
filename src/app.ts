import { Api } from "./api.ts";
import { Auth } from "./auth.ts";
import type { Ctx } from "./core/context.ts";
import { Db } from "./db.ts";
import { Limiter } from "./limits.ts";
import { Web } from "./web.ts";

export interface App {
    db: Db;
    ctx: Ctx;
    api: Api;
    web: Web;
}

export function openApp(o: {
    dbPath: string;
    baseUrl: string;
    now?: () => number;
    log?: (m: string) => void;
}): App {
    const now = o.now ?? Date.now;
    const db = new Db(o.dbPath);
    const ctx: Ctx = {
        db,
        auth: new Auth(db, now),
        limiter: new Limiter(now),
        baseUrl: o.baseUrl,
        now,
    };
    const api = new Api(ctx);
    const web = new Web({ api, baseUrl: o.baseUrl, ...(o.log ? { log: o.log } : {}) });
    return { db, ctx, api, web };
}
