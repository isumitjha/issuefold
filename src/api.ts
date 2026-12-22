import {
    type Ctx,
    type P,
    ROLE_SCOPES,
    requireScope,
    unauthorized,
    type Viewer,
    type WorkspaceRow,
} from "./core/context.ts";
import * as github from "./core/github.ts";
import * as issues from "./core/issues.ts";
import * as projects from "./core/projects.ts";
import * as teams from "./core/teams.ts";
import * as workspaces from "./core/workspaces.ts";
import { ApiError, badRequest, forbidden } from "./errors.ts";
import {
    BY_NAME,
    isChange,
    OPERATIONS,
    type Operation,
    type OpName,
    type Param,
    SCOPES,
    type Scope,
} from "./operations.ts";
import { VERSION } from "./version.ts";

/** Who is calling, before we know which workspace they are calling about. */
export type Principal =
    | { kind: "operator" }
    | { kind: "anonymous" }
    | { kind: "user"; userId: number; workspaceId: number; via: "session" }
    | {
          kind: "user";
          userId: number;
          workspaceId: number;
          via: "token";
          tokenId: number;
          scopes: string[];
          teams: number[] | null;
      };

export interface CallResult {
    status: number;
    data: unknown;
    retryAfter?: number;
}

type Handler = (ctx: Ctx, v: Viewer, p: P) => unknown;

const HANDLERS: Record<
    Exclude<OpName, "health" | "listWorkspaces" | "createWorkspace">,
    Handler
> = {
    getWorkspace: workspaces.getWorkspace,
    listMembers: workspaces.listMembers,
    invitePerson: workspaces.invitePerson,
    updateMember: workspaces.updateMember,
    resetPassword: workspaces.resetPassword,
    createAgent: workspaces.createAgent,
    updateProfile: workspaces.updateProfile,
    listTokens: workspaces.listTokens,
    createToken: workspaces.createToken,
    revokeToken: workspaces.revokeToken,
    listAudit: workspaces.listAudit,
    listTeams: teams.listTeams,
    createTeam: teams.createTeam,
    updateTeam: teams.updateTeam,
    addTeamMember: teams.addTeamMember,
    removeTeamMember: teams.removeTeamMember,
    createState: teams.createState,
    updateState: teams.updateState,
    deleteState: teams.deleteState,
    listLabels: teams.listLabels,
    createLabel: teams.createLabel,
    deleteLabel: teams.deleteLabel,
    listTemplates: teams.listTemplates,
    createTemplate: teams.createTemplate,
    deleteTemplate: teams.deleteTemplate,
    listCycles: teams.listCycles,
    listIssues: issues.listIssues,
    searchIssues: issues.searchIssues,
    createIssue: issues.createIssue,
    getIssue: issues.getIssue,
    updateIssue: issues.updateIssue,
    deleteIssue: issues.deleteIssue,
    moveIssue: issues.moveIssue,
    closeIssue: issues.closeIssue,
    claimIssue: issues.claimIssue,
    releaseIssue: issues.releaseIssue,
    addRelation: issues.addRelation,
    removeRelation: issues.removeRelation,
    addComment: issues.addComment,
    deleteComment: issues.deleteComment,
    listAgentWork: issues.listAgentWork,
    listProjects: projects.listProjects,
    createProject: projects.createProject,
    getProject: projects.getProject,
    updateProject: projects.updateProject,
    createMilestone: projects.createMilestone,
    listViews: projects.listViews,
    createView: projects.createView,
    deleteView: projects.deleteView,
    listRepos: github.listRepos,
    linkRepo: github.linkRepo,
    updateRepo: github.updateRepo,
    unlinkRepo: github.unlinkRepo,
};

const TRUE = new Set(["true", "1", "on", "yes"]);
const FALSE = new Set(["false", "0", "off", "no"]);

/**
 * Checks one value against its declared type. `loose` accepts the string forms that URLs,
 * forms and command lines carry ("12", "true", "a,b").
 */
function coerce(param: Param, value: unknown, loose: boolean): unknown {
    const fail = (what: string) => badRequest(`${param.name} must be ${what}`);
    switch (param.type) {
        case "string": {
            if (typeof value !== "string") throw fail("a string");
            // A coarse cap only: the exact limit is checked after line endings and spaces are
            // normalised (browsers send textarea line breaks as CRLF).
            if (param.max !== undefined && value.length > param.max * 2)
                throw fail(`at most ${param.max} characters`);
            if (param.enum && !param.enum.includes(value))
                throw fail(`one of ${param.enum.join(", ")}`);
            return value;
        }
        case "integer": {
            const n =
                loose && typeof value === "string" && /^-?\d{1,16}$/.test(value.trim())
                    ? Number(value)
                    : value;
            if (typeof n !== "number" || !Number.isSafeInteger(n)) throw fail("an integer");
            if (param.min !== undefined && n < param.min) throw fail(`at least ${param.min}`);
            if (param.max !== undefined && n > param.max) throw fail(`at most ${param.max}`);
            return n;
        }
        case "boolean": {
            if (typeof value === "boolean") return value;
            if (loose && typeof value === "string" && TRUE.has(value)) return true;
            if (loose && typeof value === "string" && FALSE.has(value)) return false;
            throw fail("true or false");
        }
        case "string[]": {
            const list =
                loose && typeof value === "string"
                    ? value
                          .split(",")
                          .map((s) => s.trim())
                          .filter(Boolean)
                    : value;
            if (
                !Array.isArray(list) ||
                !list.every((s) => typeof s === "string" && s.length <= 200) ||
                list.length > 100
            ) {
                throw fail("a list of strings");
            }
            return list;
        }
    }
}

const DRY_RUN: Param = {
    name: "dryRun",
    in: "body",
    type: "boolean",
    required: false,
    description: "",
};

/** Validates a call's parameters against the operation's table entry. Unknown names are errors. */
export function validate(
    op: Operation,
    raw: P,
    fromStrings: boolean,
): { params: P; dryRun: boolean } {
    const known = new Map(op.params.map((p) => [p.name, p]));
    if (isChange(op)) known.set("dryRun", DRY_RUN);
    for (const key of Object.keys(raw)) {
        if (!known.has(key)) throw badRequest(`unknown parameter ${key}`);
    }
    const params: P = {};
    for (const param of known.values()) {
        let value = Object.hasOwn(raw, param.name) ? raw[param.name] : undefined;
        const loose = fromStrings || param.in !== "body";
        // An empty list field in a form or on the command line clears the list.
        if (loose && value === "" && param.type.endsWith("[]")) value = [];
        if (value === null || (loose && value === "")) value = undefined;
        if (value === undefined) {
            if (param.required) throw badRequest(`${param.name} is required`);
            continue;
        }
        params[param.name] = coerce(param, value, loose);
    }
    const dryRun = params.dryRun === true;
    delete params.dryRun;
    return { params, dryRun };
}

interface Route {
    op: Operation;
    pattern: RegExp;
    names: string[];
}

const ALL_SCOPES: ReadonlySet<Scope> = new Set(SCOPES);

/** The JSON API: every operation in OPERATIONS, with its access rules and dry runs. */
export class Api {
    readonly ctx: Ctx;
    private readonly routes: Route[];
    private lastUpkeep = Number.NEGATIVE_INFINITY;

    constructor(ctx: Ctx) {
        this.ctx = ctx;
        this.routes = OPERATIONS.map((op) => {
            const names: string[] = [];
            const source = op.path.replace(/\{(\w+)\}/g, (_m, name: string) => {
                names.push(name);
                return "([^/]+)";
            });
            return { op, pattern: new RegExp(`^${source}$`), names };
        });
    }

    /** The operation for a request path, its path parameters, or "method" if only the method is wrong. */
    match(
        method: string,
        path: string,
    ): { op: Operation; params: Record<string, string> } | "method" | null {
        let wrongMethod = false;
        for (const route of this.routes) {
            const m = route.pattern.exec(path);
            if (!m) continue;
            if (route.op.method !== method) {
                wrongMethod = true;
                continue;
            }
            const params: Record<string, string> = {};
            route.names.forEach((name, i) => {
                params[name] = decodeURIComponent(m[i + 1] as string);
            });
            return { op: route.op, params };
        }
        return wrongMethod ? "method" : null;
    }

    /** Cycle roll-over and stale claims, at most once a minute, before calls are answered. */
    upkeep(force = false): void {
        const now = this.ctx.now();
        if (!force && now - this.lastUpkeep < 60_000) return;
        this.lastUpkeep = now;
        this.ctx.db.tx(() => {
            teams.maintainCycles(this.ctx);
            issues.expireClaims(this.ctx);
        });
    }

    /** Who the principal is in this workspace, with the scopes they hold here. */
    viewer(principal: Principal, ws: WorkspaceRow, ip: string): Viewer {
        if (principal.kind === "operator")
            return {
                workspace: ws,
                user: null,
                operator: true,
                scopes: ALL_SCOPES,
                tokenTeams: null,
                via: "operator",
                ip,
            };
        if (principal.kind !== "user") throw unauthorized();
        if (principal.workspaceId !== ws.id) throw new ApiError(404, "no such workspace");
        const user = workspaces.userById(this.ctx, principal.userId);
        if (user === null || user.disabled_at !== null) throw unauthorized();
        const allowed = ROLE_SCOPES[user.role];
        const scopes =
            principal.via === "token"
                ? allowed.filter((s) => principal.scopes.includes(s))
                : [...allowed];
        return {
            workspace: ws,
            user,
            operator: false,
            scopes: new Set(scopes),
            tokenTeams: principal.via === "token" ? principal.teams : null,
            via: principal.via,
            ip,
        };
    }

    /** Calls one operation. Errors the caller can act on become a status and a message. */
    call(principal: Principal, ip: string, name: string, raw: P, fromStrings = false): CallResult {
        try {
            const op = BY_NAME.get(name);
            if (op === undefined) throw new ApiError(404, `no operation called ${name}`);
            const { params, dryRun } = validate(op, raw, fromStrings);
            return this.run(op, principal, ip, params, dryRun);
        } catch (err) {
            if (err instanceof ApiError) {
                return {
                    status: err.status,
                    data: { error: err.message },
                    ...(err.retryAfter === null ? {} : { retryAfter: err.retryAfter }),
                };
            }
            if (err instanceof URIError) return { status: 400, data: { error: "malformed URL" } };
            throw err;
        }
    }

    private run(
        op: Operation,
        principal: Principal,
        ip: string,
        params: P,
        dryRun: boolean,
    ): CallResult {
        const ctx = this.ctx;
        let work: () => unknown;
        if (op.name === "health") {
            ctx.db.get("SELECT 1");
            work = () => ({ status: "ok", name: "issuefold", version: VERSION });
        } else if (op.access === "operator") {
            if (principal.kind !== "operator")
                throw forbidden("workspaces are managed with the issuefold CLI on the server");
            work =
                op.name === "createWorkspace"
                    ? () => workspaces.createWorkspace(ctx, params)
                    : () => workspaces.listWorkspaces(ctx);
        } else {
            // Nobody learns which workspaces a server hosts: without a session or token the
            // answer is 401, and a token or session of another workspace finds nothing.
            if (principal.kind === "anonymous") throw unauthorized();
            const ws = workspaces.workspaceBySlug(ctx, String(params.workspace));
            if (ws === null) throw new ApiError(404, "no such workspace");
            const v = this.viewer(principal, ws, ip);
            if (op.sessionOnly && v.via === "token")
                throw forbidden(
                    "API tokens can't do this: it hands out credentials. Use the web app or the CLI on the server",
                );
            if (!(op.orClaim && v.scopes.has("claim"))) requireScope(v, op.access as Scope);
            if (principal.kind === "user" && principal.via === "token")
                ctx.limiter.take("tokenCalls", String(principal.tokenId));
            else if (principal.kind === "user" && isChange(op))
                ctx.limiter.take("sessionWrites", String(principal.userId));
            this.upkeep();
            const handler = HANDLERS[op.name as keyof typeof HANDLERS];
            work = () => handler(ctx, v, params);
        }
        if (!isChange(op)) return { status: 200, data: work() };
        if (dryRun) return { status: 200, data: { dryRun: true, result: ctx.db.rollback(work) } };
        const data = ctx.db.tx(work);
        return { status: /^(create|add|invite|link)/.test(op.name) ? 201 : 200, data };
    }
}
