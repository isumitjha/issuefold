import type { Api, CallResult, Principal } from "./api.ts";
import { localPath, newSecret } from "./auth.ts";
import { LocalClient } from "./client.ts";
import type { WorkspaceRow } from "./core/context.ts";
import { handleWebhook } from "./core/github.ts";
import { acceptInvite, signIn, userById, workspaceBySlug } from "./core/workspaces.ts";
import { ApiError } from "./errors.ts";
import { ISLAND } from "./island.ts";
import { McpServer, type Message, PARSE_ERROR } from "./mcp.ts";
import { buildOpenApi } from "./openapi.ts";
import { BY_NAME, isChange } from "./operations.ts";
import * as pages from "./pages.ts";
import { STYLE } from "./style.ts";

const SECURITY_HEADERS: Record<string, string> = {
    // Scripts and styles only from this server, never inline; forms only post back here.
    "content-security-policy":
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
    "x-frame-options": "DENY",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
};

export interface WebOptions {
    api: Api;
    /** The public origin, such as https://issues.example.com. https turns on secure cookies. */
    baseUrl: string;
    log?: (message: string) => void;
}

interface Visit {
    req: Request;
    url: URL;
    ip: string;
    cookies: Map<string, string>;
    setCookies: string[];
    csrfSeed: string;
}

function parseCookies(header: string | null): Map<string, string> {
    const out = new Map<string, string>();
    for (const part of (header ?? "").split(";")) {
        const i = part.indexOf("=");
        if (i > 0) out.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
    }
    return out;
}

const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json; charset=utf-8", ...headers },
    });

const page = (status: number, body: string) =>
    new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });

const redirect = (to: string) => new Response(null, { status: 303, headers: { location: to } });

const asset = (body: string, type: string) =>
    new Response(body, {
        headers: { "content-type": type, "cache-control": "public, max-age=3600" },
    });

/** Form fields that clear a value when left empty; the API spells that "none". */
const CLEARABLE = new Set([
    "assignee",
    "dueDate",
    "parent",
    "milestone",
    "cycle",
    "lead",
    "targetDate",
    "branch",
    "prUrl",
]);

/**
 * Every route: the JSON API, MCP over HTTP, GitHub webhooks, the pages, the form posts behind
 * them, sign-in and the health check. Pages and forms call the same API operations as any
 * other client.
 */
export class Web {
    private readonly api: Api;
    private readonly secure: boolean;
    private readonly origin: string;
    private readonly log: (message: string) => void;
    private readonly openapi: string;

    constructor(o: WebOptions) {
        this.api = o.api;
        this.origin = new URL(o.baseUrl).origin;
        this.secure = this.origin.startsWith("https:");
        this.log = o.log ?? (() => {});
        this.openapi = JSON.stringify(buildOpenApi(o.baseUrl), null, 2);
    }

    private get ctx() {
        return this.api.ctx;
    }

    /** `__Host-` cookies can't be set by subdomains or over plain HTTP. */
    private cookieName(base: string): string {
        return this.secure ? `__Host-${base}` : base;
    }

    private cookie(base: string, value: string, maxAgeSeconds: number): string {
        return `${this.cookieName(base)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${this.secure ? "; Secure" : ""}`;
    }

    async handle(req: Request, ip: string): Promise<Response> {
        let res: Response;
        const cookies = parseCookies(req.headers.get("cookie"));
        const seed = cookies.get(this.cookieName("ifd_csrf"));
        const visit: Visit = {
            req,
            url: new URL(req.url),
            ip,
            cookies,
            setCookies: [],
            csrfSeed: seed && /^[\w-]{20,100}$/.test(seed) ? seed : "",
        };
        try {
            res = await this.route(visit);
        } catch (err) {
            if (err instanceof ApiError) {
                res = json(
                    err.status,
                    { error: err.message },
                    err.retryAfter ? { "retry-after": String(err.retryAfter) } : {},
                );
            } else {
                this.log(
                    `request failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
                );
                res = new Response("Something went wrong.", {
                    status: 500,
                    headers: { "content-type": "text/plain" },
                });
            }
        }
        for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
        if (this.secure) res.headers.set("strict-transport-security", "max-age=31536000");
        if (!res.headers.has("cache-control")) res.headers.set("cache-control", "no-store");
        for (const c of visit.setCookies) res.headers.append("set-cookie", c);
        return res;
    }

    private async route(v: Visit): Promise<Response> {
        const path = v.url.pathname;
        const method = v.req.method === "HEAD" ? "GET" : v.req.method;
        if (path === "/healthz") return this.health();
        if (path === "/static/style.css") return asset(STYLE, "text/css; charset=utf-8");
        if (path === "/static/app.js") return asset(ISLAND, "text/javascript; charset=utf-8");
        if (path === "/openapi.json")
            return new Response(this.openapi, {
                headers: { "content-type": "application/json; charset=utf-8" },
            });
        if (path === "/mcp") return this.mcp(v, method);
        const hook = /^\/hooks\/github\/(\d{1,12})$/.exec(path);
        if (hook) return this.webhook(v, method, Number(hook[1]));
        if (path.startsWith("/api/")) return this.apiRequest(v, method, path);
        let segments: string[];
        try {
            segments = path.split("/").filter(Boolean).map(decodeURIComponent);
        } catch {
            return page(
                400,
                pages.messagePage(
                    this.chrome(v, null, null),
                    "Bad request",
                    "That address is malformed.",
                ),
            );
        }
        if (segments.length === 0) {
            if (method !== "GET") return new Response("Method not allowed", { status: 405 });
            // A server with one workspace opens it; one hosting several never lists them.
            const list = this.api.call({ kind: "operator" }, v.ip, "listWorkspaces", {}).data as {
                workspaces: { slug: string }[];
            };
            if (list.workspaces.length === 1)
                return redirect(`/${(list.workspaces[0] as { slug: string }).slug}`);
            return page(
                200,
                pages.rootPage(this.chrome(v, null, null), list.workspaces.length === 0),
            );
        }
        const ws = workspaceBySlug(this.ctx, segments[0] as string);
        if (ws === null)
            return page(
                404,
                pages.messagePage(
                    this.chrome(v, null, null),
                    "Not found",
                    "There is no such page.",
                ),
            );
        return this.workspaceRoute(v, method, ws, segments.slice(1));
    }

    private health(): Response {
        try {
            this.ctx.db.get("SELECT 1");
            return json(200, { status: "ok" });
        } catch {
            return json(503, { status: "unavailable" });
        }
    }

    // --- callers and CSRF -------------------------------------------------------------------

    private sessionToken(v: Visit, ws: WorkspaceRow): string | undefined {
        return v.cookies.get(this.cookieName(`ifd_${ws.slug}`));
    }

    private principal(v: Visit, ws: WorkspaceRow): Principal {
        const userId = this.ctx.auth.sessionUser(this.sessionToken(v, ws));
        const user = userId === null ? null : userById(this.ctx, userId);
        if (user === null || user.workspace_id !== ws.id) return { kind: "anonymous" };
        return { kind: "user", userId: user.id, workspaceId: ws.id, via: "session" };
    }

    /** The principal of an `Authorization: Bearer` API token, or null if the token is no good. */
    private tokenPrincipal(header: string): Principal | null {
        const t = header.startsWith("Bearer ")
            ? this.ctx.auth.apiToken(header.slice(7).trim())
            : null;
        const user = t === null ? null : userById(this.ctx, t.userId);
        if (t === null || user === null) return null;
        return {
            kind: "user",
            userId: user.id,
            workspaceId: user.workspace_id,
            via: "token",
            tokenId: t.id,
            scopes: t.scopes,
            teams: t.teams,
        };
    }

    /** A token for this browser's forms, bound to its CSRF cookie and its session. */
    private csrf(v: Visit, ws: WorkspaceRow | null): string {
        if (v.csrfSeed === "") {
            v.csrfSeed = newSecret(24);
            v.setCookies.push(this.cookie("ifd_csrf", v.csrfSeed, 400 * 86_400));
        }
        const session = ws ? (this.sessionToken(v, ws) ?? "") : "";
        return this.ctx.auth.sign("csrf", `${v.csrfSeed}\u0000${session}`);
    }

    private csrfValid(v: Visit, ws: WorkspaceRow, token: string | null): boolean {
        if (v.csrfSeed === "" || token === null) return false;
        const session = this.sessionToken(v, ws) ?? "";
        return this.ctx.auth.checkSigned("csrf", `${v.csrfSeed}\u0000${session}`, token);
    }

    /** Browsers say where a request came from; anything from another site is refused. */
    private sameOrigin(v: Visit): boolean {
        const origin = v.req.headers.get("origin");
        return origin === null || origin === this.origin;
    }

    private chrome(
        v: Visit,
        ws: WorkspaceRow | null,
        viewer: pages.ViewerJson | null,
        teams: pages.TeamRef[] = [],
    ): pages.Chrome {
        return {
            workspace: ws ? { slug: ws.slug, name: ws.name } : null,
            viewer,
            teams,
            csrf: this.csrf(v, ws),
            path: v.url.pathname + v.url.search,
        };
    }

    // --- the JSON API -----------------------------------------------------------------------

    private async apiRequest(v: Visit, method: string, path: string): Promise<Response> {
        const found = this.api.match(method, path);
        if (found === null) return json(404, { error: "no such API route" });
        if (found === "method") return json(405, { error: "method not allowed" });
        const { op, params } = found;
        const raw: Record<string, unknown> = { ...params };
        let principal: Principal;
        const ws =
            params.workspace === undefined ? null : workspaceBySlug(this.ctx, params.workspace);
        const auth = v.req.headers.get("authorization");
        if (auth !== null) {
            const p = this.tokenPrincipal(auth);
            if (p === null)
                return json(401, { error: "invalid API token" }, { "www-authenticate": "Bearer" });
            principal = p;
        } else {
            principal = ws ? this.principal(v, ws) : { kind: "anonymous" };
        }
        if (isChange(op)) {
            if (!this.sameOrigin(v))
                return json(403, { error: "cross-origin requests are not accepted" });
            // Browser sessions need the page's CSRF token; API tokens are not sent by browsers.
            if (
                principal.kind === "user" &&
                principal.via === "session" &&
                !(ws && this.csrfValid(v, ws, v.req.headers.get("x-csrf-token")))
            ) {
                return json(403, { error: "missing or wrong x-csrf-token header" });
            }
            const body = await v.req.text();
            if (body.trim() !== "") {
                // A form on another site can't send JSON without asking first, and we never say yes.
                if (!(v.req.headers.get("content-type") ?? "").startsWith("application/json")) {
                    return json(415, { error: "send JSON with content-type application/json" });
                }
                let parsed: unknown;
                try {
                    parsed = JSON.parse(body);
                } catch {
                    return json(400, { error: "the body is not valid JSON" });
                }
                if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
                    return json(400, { error: "the body must be a JSON object" });
                }
                for (const [k, val] of Object.entries(parsed)) {
                    if (k === "__proto__")
                        return json(400, { error: "unknown parameter __proto__" });
                    if (!Object.hasOwn(params, k)) raw[k] = val;
                }
            }
            for (const [k, val] of v.url.searchParams) {
                if (k !== "dryRun") return json(400, { error: `unknown query parameter ${k}` });
                raw.dryRun = val === "true";
            }
        } else {
            for (const [k, val] of v.url.searchParams) {
                if (k === "__proto__") return json(400, { error: "unknown parameter __proto__" });
                if (!Object.hasOwn(params, k)) raw[k] = val;
            }
        }
        const r = this.api.call(principal, v.ip, op.name, raw);
        return json(r.status, r.data, r.retryAfter ? { "retry-after": String(r.retryAfter) } : {});
    }

    // --- MCP over HTTP ----------------------------------------------------------------------

    /**
     * The MCP Streamable HTTP transport, answering each request with one JSON response (no
     * event streams). Callers authenticate with an API token; the tools act in its workspace
     * with its scopes.
     */
    private async mcp(v: Visit, method: string): Promise<Response> {
        if (method !== "POST")
            return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
        // Browsers send Origin; a page on another site must not reach a server on localhost.
        if (!this.sameOrigin(v))
            return json(403, { error: "cross-origin requests are not accepted" });
        const principal = this.tokenPrincipal(v.req.headers.get("authorization") ?? "");
        if (principal === null || principal.kind !== "user")
            return json(
                401,
                { error: "send an API token: Authorization: Bearer ifd_…" },
                { "www-authenticate": "Bearer" },
            );
        const ws = this.ctx.db.get<{ slug: string }>("SELECT slug FROM workspaces WHERE id = $id", {
            id: principal.workspaceId,
        }) as { slug: string };
        let msg: unknown;
        try {
            msg = JSON.parse(await v.req.text());
        } catch {
            return json(400, PARSE_ERROR);
        }
        if (typeof msg !== "object" || msg === null || Array.isArray(msg))
            return json(400, {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32600, message: "send one JSON-RPC message" },
            });
        const server = new McpServer(new LocalClient(this.api, principal, v.ip), ws.slug);
        const answer = await server.handle(msg as Message);
        if (answer === null) return new Response(null, { status: 202 });
        return json(200, answer);
    }

    // --- GitHub webhooks --------------------------------------------------------------------

    private async webhook(v: Visit, method: string, repoId: number): Promise<Response> {
        if (method !== "POST")
            return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
        const body = await v.req.text();
        const r = this.ctx.db.tx(() =>
            handleWebhook(this.ctx, repoId, {
                event: v.req.headers.get("x-github-event"),
                id: v.req.headers.get("x-github-delivery"),
                signature: v.req.headers.get("x-hub-signature-256"),
                body,
                ip: v.ip,
            }),
        );
        // GitHub shows answers to the repository's admins, who may not see every team here:
        // say how many issues were touched, never which.
        return json(r.status, {
            status: r.status,
            message: r.message,
            ...(r.linked ? { linked: r.linked.length, moved: r.moved?.length ?? 0 } : {}),
        });
    }

    // --- pages ------------------------------------------------------------------------------

    private async workspaceRoute(
        v: Visit,
        method: string,
        ws: WorkspaceRow,
        rest: string[],
    ): Promise<Response> {
        const [first, second, third, ...more] = rest;
        const only = (m: string) =>
            method === m
                ? null
                : new Response("Method not allowed", { status: 405, headers: { allow: m } });
        if (first === "login" && rest.length === 1) return this.login(v, method, ws);
        if (first === "invite" && rest.length === 1) return this.invite(v, method, ws);
        if (first === "logout" && rest.length === 1) return only("POST") ?? this.logout(v, ws);

        const principal = this.principal(v, ws);
        if (principal.kind !== "user") {
            if (method !== "GET") return redirect(`/${ws.slug}/login`);
            return redirect(
                `/${ws.slug}/login?next=${encodeURIComponent(v.url.pathname + v.url.search)}`,
            );
        }
        const call = (op: string, params: Record<string, unknown> = {}) =>
            this.api.call(principal, v.ip, op, { workspace: ws.slug, ...params }, true);
        const me = call("getWorkspace").data as {
            viewer: pages.ViewerJson;
            teams: pages.TeamRef[];
        };
        const c = this.chrome(v, ws, me.viewer, me.teams);
        const data = <T>(r: CallResult): T => {
            if (r.status >= 400) throw new PageError(r);
            return r.data as T;
        };
        const templatesOf = (teams: { key: string }[]) =>
            Object.fromEntries(
                teams.map((t) => [
                    t.key,
                    data<{ templates: pages.TemplateJson[] }>(
                        call("listTemplates", { team: t.key }),
                    ).templates,
                ]),
            );
        try {
            if (first === "do" && rest.length === 1)
                return only("POST") ?? (await this.formPost(v, ws, principal, c));
            if (method !== "GET")
                return new Response("Method not allowed", {
                    status: 405,
                    headers: { allow: "GET" },
                });
            if (rest.length === 0) {
                const mine = data<pages.IssueList>(
                    call("listIssues", { assignee: "me", open: "true", limit: "200" }),
                );
                return page(
                    200,
                    pages.homePage(
                        c,
                        mine.issues,
                        data<pages.AgentWork>(call("listAgentWork")).agents,
                    ),
                );
            }
            if (first === "issues" && rest.length === 1) {
                const filters = Object.fromEntries(v.url.searchParams);
                return page(
                    200,
                    pages.listPage(
                        c,
                        null,
                        filters,
                        data<pages.IssueList>(call("listIssues", { ...filters, limit: "500" })),
                        this.listOptions(call),
                    ),
                );
            }
            if (first === "team" && second !== undefined) {
                const teams = data<{ teams: pages.TeamJson[] }>(call("listTeams")).teams;
                const team = teams.find((t) => t.key.toLowerCase() === second.toLowerCase());
                if (!team) return this.notFound(c, ws);
                if (third === undefined) {
                    const filters = {
                        open: "true",
                        ...Object.fromEntries(v.url.searchParams),
                        team: team.key,
                    };
                    return page(
                        200,
                        pages.listPage(
                            c,
                            team,
                            filters,
                            data<pages.IssueList>(call("listIssues", { ...filters, limit: "500" })),
                            this.listOptions(call),
                        ),
                    );
                }
                if (third === "board" && more.length === 0) {
                    const list = data<pages.IssueList>(
                        call("listIssues", { team: team.key, limit: "500", sort: "priority" }),
                    );
                    const agents = data<pages.AgentWork>(
                        call("listAgentWork", { team: team.key }),
                    ).agents;
                    return page(200, pages.boardPage(c, team, list.issues, agents));
                }
                if (third === "cycles" && more.length === 0) {
                    const cycles = data<{ cycles: pages.CycleJson[] }>(
                        call("listCycles", { team: team.key }),
                    ).cycles;
                    const current = team.cycles
                        ? call("listIssues", { team: team.key, cycle: "current", limit: "500" })
                        : null;
                    return page(
                        200,
                        pages.cyclesPage(
                            c,
                            team,
                            cycles,
                            current && current.status === 200
                                ? (current.data as pages.IssueList).issues
                                : [],
                        ),
                    );
                }
                return this.notFound(c, ws);
            }
            if (first === "issue" && second !== undefined && rest.length === 2) {
                const r = call("getIssue", { issue: second });
                if (r.status === 404) return this.notFound(c, ws);
                const d = data<pages.IssueDetail>(r);
                // A key from before the issue moved to another team.
                if (d.issue.key !== second.toUpperCase())
                    return redirect(`/${ws.slug}/issue/${d.issue.key}`);
                const teams = data<{ teams: pages.TeamJson[] }>(call("listTeams")).teams;
                return page(
                    200,
                    pages.issuePage(c, d, {
                        team: teams.find((t) => t.key === d.issue.team) ?? null,
                        ...this.listOptions(call),
                        projects: data<{ projects: pages.ProjectJson[] }>(call("listProjects"))
                            .projects,
                        cycles: d.issue.team
                            ? ((
                                  call("listCycles", { team: d.issue.team }).data as {
                                      cycles?: pages.CycleJson[];
                                  }
                              ).cycles ?? [])
                            : [],
                    }),
                );
            }
            if (first === "new" && rest.length === 1) {
                const o = this.listOptions(call);
                const templates = templatesOf(o.teams);
                const team = v.url.searchParams.get("team")?.toUpperCase() ?? null;
                const name = v.url.searchParams.get("template")?.toLowerCase();
                return page(
                    200,
                    pages.newIssuePage(c, team, v.url.searchParams.get("parent"), o, {
                        templates,
                        chosen:
                            templates[team ?? ""]?.find((t) => t.name.toLowerCase() === name) ??
                            null,
                    }),
                );
            }
            if (first === "projects" && rest.length === 1)
                return page(
                    200,
                    pages.projectsPage(
                        c,
                        data<{ projects: pages.ProjectJson[] }>(call("listProjects")).projects,
                    ),
                );
            if (first === "project" && second !== undefined && rest.length === 2) {
                if (!/^\d{1,12}$/.test(second)) return this.notFound(c, ws);
                const r = call("getProject", { project: second });
                if (r.status === 404) return this.notFound(c, ws);
                const project = data<{ project: pages.ProjectJson }>(r).project;
                const list = data<pages.IssueList>(
                    call("listIssues", { project: second, limit: "500" }),
                );
                return page(200, pages.projectPage(c, project, list.issues));
            }
            if (first === "search" && rest.length === 1) {
                const q = (v.url.searchParams.get("q") ?? "").slice(0, 200).trim();
                const r = q
                    ? data<{ results: pages.SearchHit[] }>(call("searchIssues", { q })).results
                    : [];
                return page(200, pages.searchPage(c, q, r));
            }
            if (first === "views" && rest.length === 1)
                return page(
                    200,
                    pages.viewsPage(c, data<{ views: pages.ViewJson[] }>(call("listViews")).views),
                );
            if (first === "agents" && rest.length === 1)
                return page(
                    200,
                    pages.agentsPage(
                        c,
                        data<pages.AgentWork>(call("listAgentWork")).agents,
                        data<{ members: pages.MemberJson[] }>(call("listMembers")).members,
                    ),
                );
            if (first === "me" && rest.length === 1)
                return page(
                    200,
                    pages.mePage(c, data<{ tokens: pages.TokenJson[] }>(call("listTokens")).tokens),
                );
            if (first === "settings" && rest.length === 1) {
                if (me.viewer.role !== "admin")
                    return page(
                        403,
                        pages.messagePage(
                            c,
                            "Admins only",
                            "Only workspace admins can open the settings.",
                            `/${ws.slug}`,
                        ),
                    );
                const teams = data<{ teams: pages.TeamJson[] }>(call("listTeams")).teams;
                return page(
                    200,
                    pages.settingsPage(c, {
                        members: data<{ members: pages.MemberJson[] }>(call("listMembers")).members,
                        teams,
                        templates: templatesOf(teams),
                        labels: data<{ labels: pages.LabelJson[] }>(call("listLabels")).labels,
                        tokens: data<{ tokens: pages.TokenJson[] }>(call("listTokens")).tokens,
                        repos: data<{ repos: pages.RepoJson[] }>(call("listRepos")).repos,
                        audit: data<{ entries: pages.AuditJson[] }>(
                            call("listAudit", { limit: "100" }),
                        ).entries,
                    }),
                );
            }
            return this.notFound(c, ws);
        } catch (err) {
            if (err instanceof PageError)
                return page(
                    err.result.status,
                    pages.messagePage(
                        c,
                        err.result.status === 404 ? "Not found" : "That didn't work",
                        (err.result.data as { error: string }).error,
                        `/${ws.slug}`,
                    ),
                );
            throw err;
        }
    }

    private listOptions(
        call: (op: string, params?: Record<string, unknown>) => CallResult,
    ): pages.Options {
        return {
            teams: (call("listTeams").data as { teams: pages.TeamJson[] }).teams ?? [],
            members: (call("listMembers").data as { members: pages.MemberJson[] }).members ?? [],
            labels: (call("listLabels").data as { labels: pages.LabelJson[] }).labels ?? [],
        };
    }

    private notFound(c: pages.Chrome, ws: WorkspaceRow): Response {
        return page(
            404,
            pages.messagePage(
                c,
                "Not found",
                "There is no such page, or you can't see it.",
                `/${ws.slug}`,
            ),
        );
    }

    private async form(v: Visit): Promise<URLSearchParams | null> {
        if (
            !(v.req.headers.get("content-type") ?? "").startsWith(
                "application/x-www-form-urlencoded",
            )
        )
            return null;
        return new URLSearchParams(await v.req.text());
    }

    /** A form post from a page: one API operation, with the browser's session and CSRF token. */
    private async formPost(
        v: Visit,
        ws: WorkspaceRow,
        principal: Principal,
        c: pages.Chrome,
    ): Promise<Response> {
        const form = await this.form(v);
        if (form === null || !this.sameOrigin(v) || !this.csrfValid(v, ws, form.get("_csrf")))
            return page(
                403,
                pages.messagePage(
                    c,
                    "Form expired",
                    "Reload the page and try again.",
                    `/${ws.slug}`,
                ),
            );
        const back = localPath(form.get("_back"), `/${ws.slug}`);
        const name = form.get("_op") ?? "";
        const op = BY_NAME.get(name);
        if (op === undefined || !isChange(op) || op.access === "operator")
            return page(400, pages.messagePage(c, "That didn't work", "Unknown action.", back));
        const raw: Record<string, unknown> = { workspace: ws.slug };
        for (const param of op.params) {
            const values = form.getAll(param.name);
            if (param.name === "workspace" || values.length === 0) continue;
            // The last value wins: an unticked checkbox sends nothing, so a hidden "false" comes
            // before it. Lists come as several values (a multiple select) or one comma list.
            let value: string = values[values.length - 1] as string;
            if (param.type === "string[]" && values.length > 1)
                value = values.filter(Boolean).join(",");
            if (value === "" && CLEARABLE.has(param.name)) value = "none";
            raw[param.name] = value;
        }
        const r = this.api.call(principal, v.ip, name, raw, true);
        if (r.status >= 400) {
            const error = (r.data as { error: string }).error;
            return page(
                r.status,
                pages.messagePage(
                    c,
                    r.status === 429 ? "Slow down" : "That didn't work",
                    error,
                    back,
                ),
            );
        }
        const d = r.data as Record<string, unknown>;
        switch (name) {
            case "createToken":
                return page(
                    200,
                    pages.secretPage(
                        c,
                        "Your new API token",
                        "Copy it now: it is not shown again.",
                        String(d.token),
                        back,
                    ),
                );
            case "invitePerson":
            case "resetPassword":
                return page(
                    200,
                    pages.secretPage(
                        c,
                        "One-time sign-in link",
                        "Send this link to them. It works once, for 7 days.",
                        String(d.url),
                        back,
                    ),
                );
            case "linkRepo": {
                const repo = d.repo as { webhookUrl: string };
                return page(
                    200,
                    pages.secretPage(
                        c,
                        "Webhook for GitHub",
                        `In the repository's settings, add a webhook with the payload URL ${repo.webhookUrl}, content type application/json, this secret, and the events "Pull requests", "Branch or tag creation" and "Branch or tag deletion". The secret is not shown again.`,
                        String(d.secret),
                        back,
                    ),
                );
            }
            case "createIssue":
            case "moveIssue":
                return redirect(`/${ws.slug}/issue/${(d.issue as { key: string }).key}`);
            case "deleteIssue":
                return redirect(`/${ws.slug}`);
            case "updateProfile":
                // A new password ends every session; this browser gets a fresh one.
                if (raw.password !== undefined && principal.kind === "user")
                    this.startSession(v, ws, principal.userId);
                return redirect(back);
            case "createView":
                return redirect(`/${ws.slug}/issues?${(d.view as { filters: string }).filters}`);
            case "createProject":
                return redirect(`/${ws.slug}/project/${(d.project as { id: number }).id}`);
            default:
                return redirect(back);
        }
    }

    private startSession(v: Visit, ws: WorkspaceRow, userId: number): void {
        this.ctx.auth.endSession(this.sessionToken(v, ws));
        const token = this.ctx.auth.createSession(userId);
        v.setCookies.push(this.cookie(`ifd_${ws.slug}`, token, 30 * 86_400));
    }

    private async logout(v: Visit, ws: WorkspaceRow): Promise<Response> {
        const form = await this.form(v);
        if (form === null || !this.sameOrigin(v) || !this.csrfValid(v, ws, form.get("_csrf")))
            return redirect(`/${ws.slug}`);
        this.ctx.auth.endSession(this.sessionToken(v, ws));
        v.setCookies.push(this.cookie(`ifd_${ws.slug}`, "", 0));
        return redirect(`/${ws.slug}/login`);
    }

    private nextPage(next: string | null, ws: WorkspaceRow): string {
        const path = localPath(next, `/${ws.slug}`);
        return path === `/${ws.slug}` ||
            path.startsWith(`/${ws.slug}/`) ||
            path.startsWith(`/${ws.slug}?`)
            ? path
            : `/${ws.slug}`;
    }

    private async login(v: Visit, method: string, ws: WorkspaceRow): Promise<Response> {
        const c = this.chrome(v, ws, null);
        if (method === "GET")
            return page(
                200,
                pages.loginPage(c, this.nextPage(v.url.searchParams.get("next"), ws), null),
            );
        if (method !== "POST") return new Response("Method not allowed", { status: 405 });
        const form = await this.form(v);
        if (form === null || !this.sameOrigin(v) || !this.csrfValid(v, ws, form.get("_csrf")))
            return page(403, pages.loginPage(c, `/${ws.slug}`, "The form expired. Try again."));
        const next = this.nextPage(form.get("next"), ws);
        let userId: number | null;
        try {
            userId = this.ctx.db.tx(() =>
                signIn(this.ctx, ws, form.get("email") ?? "", form.get("password") ?? "", v.ip),
            );
        } catch (err) {
            if (err instanceof ApiError && err.status === 429)
                return page(
                    429,
                    pages.loginPage(
                        c,
                        next,
                        "Too many attempts. Wait a few minutes and try again.",
                    ),
                );
            throw err;
        }
        if (userId === null)
            return page(401, pages.loginPage(c, next, "That email and password don't match."));
        this.startSession(v, ws, userId);
        return redirect(next);
    }

    /** One-time links: opening one only shows a form, so link scanners can't use it up. */
    private async invite(v: Visit, method: string, ws: WorkspaceRow): Promise<Response> {
        const c = this.chrome(v, ws, null);
        if (method === "GET") {
            const token = v.url.searchParams.get("token") ?? "";
            const userId = this.ctx.auth.peekInvite(token);
            const user = userId === null ? null : userById(this.ctx, userId);
            const valid = user !== null && user.workspace_id === ws.id;
            return page(
                valid ? 200 : 400,
                pages.invitePage(c, valid ? token : "", valid ? user.email : null, null),
            );
        }
        if (method !== "POST") return new Response("Method not allowed", { status: 405 });
        const form = await this.form(v);
        if (form === null || !this.sameOrigin(v) || !this.csrfValid(v, ws, form.get("_csrf")))
            return page(
                403,
                pages.messagePage(c, "Form expired", "Open the link again.", `/${ws.slug}/login`),
            );
        const token = form.get("token") ?? "";
        let userId: number | null;
        try {
            userId = acceptInvite(this.ctx, ws, token, form.get("password") ?? "", v.ip);
        } catch (err) {
            if (err instanceof ApiError && err.status < 500)
                return page(err.status, pages.invitePage(c, token, null, err.message));
            throw err;
        }
        if (userId === null) return page(400, pages.invitePage(c, "", null, null));
        this.startSession(v, ws, userId);
        return redirect(`/${ws.slug}`);
    }
}

/** An API answer a page can't be drawn without. */
class PageError extends Error {
    readonly result: CallResult;

    constructor(result: CallResult) {
        super(String((result.data as { error?: string }).error));
        this.result = result;
    }
}
