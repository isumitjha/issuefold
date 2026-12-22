import type { Auth } from "../auth.ts";
import type { Db } from "../db.ts";
import { ApiError, badRequest, forbidden, notFound } from "../errors.ts";
import type { Limiter } from "../limits.ts";
import { SCOPES, type Scope, type StateType } from "../operations.ts";
import { cleanLine, cleanText, normalizeEmail } from "../text.ts";

export interface Ctx {
    db: Db;
    auth: Auth;
    limiter: Limiter;
    /** The server's public origin, for links. */
    baseUrl: string;
    now: () => number;
}

export interface WorkspaceRow {
    id: number;
    slug: string;
    name: string;
    created_at: number;
}

export interface UserRow {
    id: number;
    workspace_id: number;
    kind: "person" | "agent";
    handle: string;
    name: string;
    email: string | null;
    role: "admin" | "member" | "viewer";
    password_hash: string | null;
    disabled_at: number | null;
    created_at: number;
}

/**
 * Who is asking, inside one workspace. The local CLI is the operator and may do anything; it has
 * no user. Everyone else is a user, with the scopes of their session or token.
 */
export interface Viewer {
    workspace: WorkspaceRow;
    user: UserRow | null;
    operator: boolean;
    scopes: ReadonlySet<Scope>;
    /** The teams an API token is limited to; null when it is not limited. */
    tokenTeams: readonly number[] | null;
    via: "operator" | "session" | "token";
    ip: string;
}

export type P = Record<string, unknown>;

/** What each role may do at most. Agents are never admins. */
export const ROLE_SCOPES: Record<UserRow["role"], readonly Scope[]> = {
    admin: SCOPES,
    member: ["read", "comment", "claim", "write"],
    viewer: ["read", "comment"],
};

export const isAdmin = (v: Viewer) => v.operator || v.scopes.has("admin");

export function requireScope(v: Viewer, scope: Scope): void {
    if (v.operator || v.scopes.has(scope)) return;
    throw forbidden(
        v.via === "token"
            ? `this token does not have the ${scope} scope`
            : `your role does not allow this (${scope})`,
    );
}

export const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

export function actorLabel(v: Viewer): string {
    return v.user ? v.user.handle : "operator";
}

/** A one-line field: trimmed, whitespace collapsed, within its length limits. */
export function line(value: unknown, field: string, min: number, max: number): string {
    const s = cleanLine(String(value ?? ""));
    if (s.length < min)
        throw badRequest(
            min <= 1 ? `${field} is required` : `${field} must be at least ${min} characters`,
        );
    if (s.length > max) throw badRequest(`${field} must be at most ${max} characters`);
    return s;
}

/** A multi-line field. */
export function text(value: unknown, field: string, max: number, min = 0): string {
    const s = cleanText(String(value ?? ""));
    if (s.length < min) throw badRequest(`${field} is required`);
    if (s.length > max) throw badRequest(`${field} must be at most ${max} characters`);
    return s;
}

export function email(value: unknown): string {
    const e = normalizeEmail(String(value ?? ""));
    if (e === null) throw badRequest("email is not a valid address");
    return e;
}

/** "" and "none" both mean "clear this field". */
export const isNone = (value: unknown) => value === "" || value === "none";

/** A calendar date, YYYY-MM-DD, that exists. */
export function date(value: unknown, field: string): string {
    const s = String(value);
    const d = new Date(`${s}T00:00:00Z`);
    if (
        !/^\d{4}-\d{2}-\d{2}$/.test(s) ||
        Number.isNaN(d.getTime()) ||
        iso(d.getTime())?.slice(0, 10) !== s
    )
        throw badRequest(`${field} must be a date, YYYY-MM-DD`);
    return s;
}

export const HANDLE = /^[a-z0-9](?:[a-z0-9_-]{0,38}[a-z0-9])?$/i;

export function handle(value: unknown): string {
    const s = String(value ?? "").trim();
    if (!HANDLE.test(s))
        throw badRequest("handle must be letters, digits, - and _, at most 40 characters");
    return s.toLowerCase();
}

// --- audit ----------------------------------------------------------------------------------

export function audit(
    ctx: Ctx,
    v: Viewer | null,
    workspaceId: number | null,
    action: string,
    target: string,
    detail: Record<string, unknown> = {},
): void {
    ctx.db.run(
        `INSERT INTO audit (workspace_id, actor, action, target, detail, ip, created_at)
         VALUES ($w, $actor, $action, $target, $detail, $ip, $now)`,
        {
            w: workspaceId,
            actor: v === null ? "system" : `${actorLabel(v)}${v.via === "token" ? " (token)" : ""}`,
            action,
            target,
            detail: JSON.stringify(detail),
            ip: v?.ip ?? null,
            now: ctx.now(),
        },
    );
}

// --- members --------------------------------------------------------------------------------

export function userByHandle(ctx: Ctx, v: Viewer, value: unknown): UserRow {
    const u = ctx.db.get<UserRow>("SELECT * FROM users WHERE workspace_id = $w AND handle = $h", {
        w: v.workspace.id,
        h: String(value ?? "").trim(),
    });
    if (u === undefined) throw notFound(`no member with the handle ${String(value)}`);
    return u;
}

// --- teams and what each viewer may see -------------------------------------------------------

export interface TeamRow {
    id: number;
    workspace_id: number;
    key: string;
    name: string;
    private: number;
    next_number: number;
    cycle_weeks: number | null;
    cycle_start: string | null;
    claim_hours: number;
    created_at: number;
}

/**
 * The IDs of the teams the viewer may see: public teams, private teams they belong to (every
 * team for admins and the operator), narrowed to the teams their token is limited to.
 */
export function visibleTeamIds(ctx: Ctx, v: Viewer): number[] {
    const all = v.operator || v.user?.role === "admin";
    const rows = ctx.db.all<{ id: number }>(
        `SELECT id FROM teams WHERE workspace_id = $w AND ($all = 1 OR private = 0
            OR id IN (SELECT team_id FROM team_members WHERE user_id = $u))
         ORDER BY key`,
        { w: v.workspace.id, all: all ? 1 : 0, u: v.user?.id ?? 0 },
    );
    const ids = rows.map((r) => r.id);
    return v.tokenTeams === null ? ids : ids.filter((id) => v.tokenTeams?.includes(id));
}

/** JSON for `IN (SELECT value FROM json_each($teams))`. */
export const teamList = (ctx: Ctx, v: Viewer) => JSON.stringify(visibleTeamIds(ctx, v));

/** A team the viewer may see, or 404: a private team looks exactly like a missing one. */
export function visibleTeam(ctx: Ctx, v: Viewer, key: unknown): TeamRow {
    const t = ctx.db.get<TeamRow>("SELECT * FROM teams WHERE workspace_id = $w AND key = $k", {
        w: v.workspace.id,
        k: String(key ?? "").trim(),
    });
    if (t === undefined || !visibleTeamIds(ctx, v).includes(t.id)) throw notFound("no such team");
    return t;
}

export interface StateRow {
    id: number;
    team_id: number;
    name: string;
    type: StateType;
    position: number;
}

export function teamStates(ctx: Ctx, teamId: number): StateRow[] {
    return ctx.db.all<StateRow>("SELECT * FROM states WHERE team_id = $t ORDER BY position, id", {
        t: teamId,
    });
}

export function stateByName(ctx: Ctx, teamId: number, name: unknown): StateRow {
    const s = ctx.db.get<StateRow>("SELECT * FROM states WHERE team_id = $t AND name = $n", {
        t: teamId,
        n: String(name ?? "").trim(),
    });
    if (s === undefined) throw badRequest(`the team has no state called ${String(name)}`);
    return s;
}

/** The first state of a type in the team's workflow, if it has one. */
export function firstState(ctx: Ctx, teamId: number, type: StateType): StateRow | null {
    return (
        ctx.db.get<StateRow>(
            "SELECT * FROM states WHERE team_id = $t AND type = $type ORDER BY position, id LIMIT 1",
            { t: teamId, type },
        ) ?? null
    );
}

export const CLOSED_TYPES = new Set<StateType>(["done", "canceled"]);

// --- issues ---------------------------------------------------------------------------------

export interface IssueRow {
    id: number;
    workspace_id: number;
    team_id: number;
    number: number;
    title: string;
    description: string;
    state_id: number;
    priority: number;
    estimate: number | null;
    assignee_id: number | null;
    creator_id: number | null;
    external_creator: string | null;
    due_date: string | null;
    parent_id: number | null;
    project_id: number | null;
    milestone_id: number | null;
    cycle_id: number | null;
    agent_ready: number;
    acceptance: string;
    claimed_by: number | null;
    claimed_at: number | null;
    claim_touched_at: number | null;
    stale_claim: string | null;
    branch: string | null;
    pr_url: string | null;
    created_at: number;
    updated_at: number;
    started_at: number | null;
    completed_at: number | null;
    canceled_at: number | null;
}

export const ISSUE_KEY = /^([A-Za-z][A-Za-z0-9]{1,6})-(\d{1,9})$/;

/**
 * An issue the viewer may see, by its key, or 404. Issues of hidden teams are never found. A key
 * the issue had before it moved to another team finds it too, but only for viewers who can see
 * that team as well, so a private team's keys never show outside it.
 */
export function visibleIssue(ctx: Ctx, v: Viewer, key: unknown): IssueRow {
    const m = ISSUE_KEY.exec(String(key ?? "").trim());
    const missing = () => notFound(`no issue ${String(key)}`);
    if (!m) throw missing();
    const where = { w: v.workspace.id, k: m[1] as string, n: Number(m[2]) };
    const visible = visibleTeamIds(ctx, v);
    const row = ctx.db.get<IssueRow>(
        `SELECT i.* FROM issues i JOIN teams t ON t.id = i.team_id
         WHERE t.workspace_id = $w AND t.key = $k AND i.number = $n`,
        where,
    );
    if (row !== undefined) {
        if (!visible.includes(row.team_id)) throw missing();
        return row;
    }
    const moved = ctx.db.get<IssueRow & { old_team: number }>(
        `SELECT i.*, a.team_id AS old_team FROM issue_aliases a JOIN teams t ON t.id = a.team_id
         JOIN issues i ON i.id = a.issue_id WHERE t.workspace_id = $w AND t.key = $k AND a.number = $n`,
        where,
    );
    if (
        moved === undefined ||
        !visible.includes(moved.old_team) ||
        !visible.includes(moved.team_id)
    )
        throw missing();
    const { old_team: _, ...issue } = moved;
    return issue;
}

export function issueKey(ctx: Ctx, issue: { team_id: number; number: number }): string {
    const t = ctx.db.get<{ key: string }>("SELECT key FROM teams WHERE id = $id", {
        id: issue.team_id,
    });
    return `${t?.key ?? "?"}-${issue.number}`;
}

export function activity(
    ctx: Ctx,
    v: Viewer | null,
    issueId: number,
    kind: string,
    detail: Record<string, unknown> = {},
    label?: string,
): void {
    ctx.db.run(
        `INSERT INTO activity (issue_id, actor_id, actor_label, kind, detail, created_at)
         VALUES ($i, $a, $l, $k, $d, $now)`,
        {
            i: issueId,
            a: v?.user?.id ?? null,
            l: label ?? (v?.user ? null : "operator"),
            k: kind,
            d: JSON.stringify(detail),
            now: ctx.now(),
        },
    );
    if (v?.user) touchClaim(ctx, issueId, v.user.id);
}

/** Anything the claimer does to an issue renews the claim's lease. */
export function touchClaim(ctx: Ctx, issueId: number, userId: number): void {
    ctx.db.run("UPDATE issues SET claim_touched_at = $now WHERE id = $i AND claimed_by = $u", {
        i: issueId,
        u: userId,
        now: ctx.now(),
    });
}

export function unauthorized(): ApiError {
    return new ApiError(401, "sign in first, or send an API token");
}
