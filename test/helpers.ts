import type { Principal } from "../src/api.ts";
import { type App, openApp } from "../src/app.ts";
import type { UserRow, WorkspaceRow } from "../src/core/context.ts";
import { workspaceBySlug } from "../src/core/workspaces.ts";

export const BASE = "https://issues.example.com";

/** API answers in tests: their shapes are asserted, not declared. */
// biome-ignore lint/suspicious/noExplicitAny: tests read answers by asserting on them
type Answer = any;
export const OPERATOR: Principal = { kind: "operator" };
export const ANON: Principal = { kind: "anonymous" };

export interface World {
    app: App;
    now: { ms: number };
    ws: WorkspaceRow;
    call: (
        who: Principal,
        op: string,
        params?: Record<string, unknown>,
        ip?: string,
    ) => { status: number; data: Answer; retryAfter?: number };
    /** A member signed in through the web app. */
    session: (handle: string) => Principal;
    /** A token for `handle` with these scopes (and teams), as the server would resolve it. */
    token: (handle: string, scopes: string[], teams?: string[]) => Principal & { token: string };
    /** Creates an issue as the operator; returns its key. */
    issue: (team: string, title: string, fields?: Record<string, unknown>) => string;
    user: (handle: string) => UserRow;
}

/**
 * A workspace "acme" on an in-memory database with a clock the test moves. People: ada
 * (admin), ben (member), cy (viewer), dee (member, in the private team). Agents: bot1, bot2
 * (bot2 is in the private team). Teams: ENG (public) and SEC (private). Labels: bug, feature.
 */
export function world(): World {
    const now = { ms: Date.UTC(2026, 5, 1, 12) };
    const app = openApp({ dbPath: ":memory:", baseUrl: BASE, now: () => now.ms });
    const call: World["call"] = (who, op, params = {}, ip = "203.0.113.9") =>
        app.api.call(who, ip, op, params) as { status: number; data: Answer; retryAfter?: number };
    const ok = (r: { status: number; data: unknown }) => {
        if (r.status >= 400) throw new Error(`setup failed: ${JSON.stringify(r.data)}`);
        return r;
    };
    const W = { workspace: "acme" };
    ok(
        call(OPERATOR, "createWorkspace", {
            slug: "acme",
            name: "Acme",
            adminEmail: "ada@example.com",
            adminName: "Ada",
        }),
    );
    for (const [handle, role] of [
        ["ben", "member"],
        ["cy", "viewer"],
        ["dee", "member"],
    ] as const)
        ok(
            call(OPERATOR, "invitePerson", {
                ...W,
                email: `${handle}@example.com`,
                name: handle,
                handle,
                role,
            }),
        );
    ok(call(OPERATOR, "createAgent", { ...W, handle: "bot1", name: "Bot one" }));
    ok(call(OPERATOR, "createAgent", { ...W, handle: "bot2", name: "Bot two" }));
    ok(call(OPERATOR, "createTeam", { ...W, key: "ENG", name: "Engineering" }));
    ok(
        call(OPERATOR, "createTeam", {
            ...W,
            key: "SEC",
            name: "Security",
            private: true,
            members: ["dee", "bot2"],
        }),
    );
    ok(call(OPERATOR, "createLabel", { ...W, name: "bug", color: "#cc3333" }));
    ok(call(OPERATOR, "createLabel", { ...W, name: "feature" }));
    const ws = workspaceBySlug(app.ctx, "acme") as WorkspaceRow;
    const user = (handle: string) =>
        app.db.get<UserRow>("SELECT * FROM users WHERE workspace_id = $w AND handle = $h", {
            w: ws.id,
            h: handle,
        }) as UserRow;
    const session: World["session"] = (handle) => ({
        kind: "user",
        userId: user(handle).id,
        workspaceId: ws.id,
        via: "session",
    });
    const token: World["token"] = (handle, scopes, teams) => {
        const r = ok(
            call(OPERATOR, "createToken", {
                ...W,
                user: handle,
                label: "test",
                scopes,
                ...(teams ? { teams } : {}),
            }),
        );
        const raw = (r.data as { token: string }).token;
        const t = app.ctx.auth.apiToken(raw);
        if (t === null) throw new Error("token did not resolve");
        return {
            kind: "user",
            userId: t.userId,
            workspaceId: ws.id,
            via: "token",
            tokenId: t.id,
            scopes: t.scopes,
            teams: t.teams,
            token: raw,
        };
    };
    const issue: World["issue"] = (team, title, fields = {}) =>
        (
            ok(call(OPERATOR, "createIssue", { ...W, team, title, ...fields })).data as {
                issue: { key: string };
            }
        ).issue.key;
    return { app, now, ws, call, session, token, issue, user };
}

/** A browser with a cookie jar, talking to the server's handler directly (no port is bound). */
export class Browser {
    readonly cookies = new Map<string, string>();
    readonly app: App;
    readonly ip: string;
    lastHtml = "";

    constructor(app: App, ip = "198.51.100.7") {
        this.app = app;
        this.ip = ip;
    }

    async request(path: string, init: RequestInit = {}): Promise<Response> {
        const headers = new Headers(init.headers);
        if (this.cookies.size > 0)
            headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
        const res = await this.app.web.handle(
            new Request(`${BASE}${path}`, { ...init, headers }),
            this.ip,
        );
        for (const c of res.headers.getSetCookie()) {
            const [pair] = c.split(";");
            const [name, value] = (pair as string).split("=") as [string, string];
            if (/Max-Age=0/.test(c)) this.cookies.delete(name);
            else this.cookies.set(name, value);
        }
        return res;
    }

    async get(path: string): Promise<Response> {
        const res = await this.request(path);
        if ((res.headers.get("content-type") ?? "").startsWith("text/html"))
            this.lastHtml = await res.clone().text();
        return res;
    }

    /** The CSRF token of the last page loaded. */
    csrf(): string {
        const m =
            /name="_csrf" value="([^"]+)"/.exec(this.lastHtml) ??
            /name="csrf-token" content="([^"]+)"/.exec(this.lastHtml);
        if (!m) throw new Error("no CSRF token on the last page");
        return m[1] as string;
    }

    post(
        path: string,
        form: Record<string, string | string[]>,
        headers: Record<string, string> = {},
    ) {
        const body = new URLSearchParams();
        for (const [k, v] of Object.entries(form))
            for (const one of Array.isArray(v) ? v : [v]) body.append(k, one);
        return this.request(path, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
            body: body.toString(),
        });
    }

    /** Runs an API operation through a page form, the way a person clicking a button does. */
    async act(op: string, fields: Record<string, string | string[]>, from = "/acme") {
        await this.get(from);
        return this.post("/acme/do", { _op: op, _csrf: this.csrf(), _back: from, ...fields });
    }
}

/** Gives a person a password through their one-time link, then signs a browser in. */
export async function signIn(
    b: Browser,
    w: World,
    handle: string,
    password = "correct horse battery",
): Promise<void> {
    const r = w.call(OPERATOR, "resetPassword", { workspace: "acme", user: handle });
    const token = /token=([\w-]+)/.exec(r.data.url)?.[1] as string;
    await b.get(`/acme/invite?token=${token}`);
    const set = await b.post("/acme/invite", { _csrf: b.csrf(), token, password });
    if (set.status !== 303) throw new Error(`setting the password failed: ${set.status}`);
    // Setting a password signs in; sign out and in again with it, as people do.
    await b.get("/acme");
    await b.post("/acme/logout", { _csrf: b.csrf() });
    await b.get("/acme/login");
    const res = await b.post("/acme/login", {
        _csrf: b.csrf(),
        email: `${handle}@example.com`,
        password,
        next: "/acme",
    });
    if (res.status !== 303) throw new Error(`sign-in failed: ${res.status}`);
}
