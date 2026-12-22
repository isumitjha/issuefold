import { checkPassword, hashPassword, MIN_PASSWORD } from "../auth.ts";
import { badRequest, conflict, forbidden, notFound } from "../errors.ts";
import { ipKey } from "../limits.ts";
import { SCOPES, type Scope } from "../operations.ts";
import { SLUG } from "../text.ts";
import {
    audit,
    type Ctx,
    email,
    handle,
    isAdmin,
    iso,
    line,
    type P,
    ROLE_SCOPES,
    type UserRow,
    userByHandle,
    type Viewer,
    visibleTeam,
    visibleTeamIds,
    type WorkspaceRow,
} from "./context.ts";

export const RESERVED_SLUGS = new Set([
    "api",
    "static",
    "healthz",
    "openapi.json",
    "favicon.ico",
    "robots.txt",
    "mcp",
    "hooks",
]);

export function workspaceBySlug(ctx: Ctx, slug: string): WorkspaceRow | null {
    return (
        ctx.db.get<WorkspaceRow>("SELECT * FROM workspaces WHERE slug = $s", {
            s: slug.toLowerCase(),
        }) ?? null
    );
}

export function userById(ctx: Ctx, id: number): UserRow | null {
    return ctx.db.get<UserRow>("SELECT * FROM users WHERE id = $id", { id }) ?? null;
}

const workspaceJson = (ctx: Ctx, w: WorkspaceRow) => ({
    slug: w.slug,
    name: w.name,
    url: `${ctx.baseUrl}/${w.slug}`,
});

export function memberJson(u: UserRow, showEmail: boolean) {
    return {
        handle: u.handle,
        name: u.name,
        kind: u.kind,
        role: u.role,
        email: showEmail ? u.email : null,
        disabled: u.disabled_at !== null,
        hasPassword: u.password_hash !== null,
    };
}

export function inviteUrl(ctx: Ctx, w: WorkspaceRow, token: string): string {
    return `${ctx.baseUrl}/${w.slug}/invite?token=${token}`;
}

/** A free handle from a name or address: "Ana Lima" or "ana@x" gives "ana-lima" or "ana". */
function freeHandle(ctx: Ctx, workspaceId: number, wanted: string): string {
    const base =
        wanted
            .toLowerCase()
            .replace(/@.*$/, "")
            .normalize("NFKD")
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 30) || "member";
    for (let n = 1; ; n++) {
        const h = n === 1 ? base : `${base}-${n}`;
        if (
            ctx.db.get("SELECT 1 FROM users WHERE workspace_id = $w AND handle = $h", {
                w: workspaceId,
                h,
            }) === undefined
        )
            return h;
    }
}

export function listWorkspaces(ctx: Ctx) {
    return {
        workspaces: ctx.db
            .all<WorkspaceRow>("SELECT * FROM workspaces ORDER BY slug")
            .map((w) => workspaceJson(ctx, w)),
    };
}

export function createWorkspace(ctx: Ctx, p: P) {
    const slug = String(p.slug).trim().toLowerCase();
    if (!SLUG.test(slug))
        throw badRequest("slug must be lower-case letters, digits and hyphens, at most 40");
    if (RESERVED_SLUGS.has(slug)) throw badRequest(`${slug} is reserved`);
    if (workspaceBySlug(ctx, slug)) throw conflict(`workspace ${slug} already exists`);
    const name = line(p.name, "name", 1, 80);
    const address = email(p.adminEmail);
    const adminName = p.adminName ? line(p.adminName, "adminName", 1, 80) : address;
    const now = ctx.now();
    const { id } = ctx.db.run(
        "INSERT INTO workspaces (slug, name, created_at) VALUES ($s, $n, $now)",
        { s: slug, n: name, now },
    );
    const { id: adminId } = ctx.db.run(
        `INSERT INTO users (workspace_id, kind, handle, name, email, role, created_at)
         VALUES ($w, 'person', $h, $n, $e, 'admin', $now)`,
        { w: id, h: freeHandle(ctx, id, address), n: adminName, e: address, now },
    );
    const w = ctx.db.get<WorkspaceRow>("SELECT * FROM workspaces WHERE id = $id", {
        id,
    }) as WorkspaceRow;
    audit(ctx, null, id, "workspace.create", slug, { admin: address });
    return {
        workspace: workspaceJson(ctx, w),
        admin: memberJson(userById(ctx, adminId) as UserRow, true),
        setupUrl: inviteUrl(ctx, w, ctx.auth.createInvite(adminId)),
    };
}

export function getWorkspace(ctx: Ctx, v: Viewer) {
    const ids = visibleTeamIds(ctx, v);
    const teams = ctx.db.all<{ key: string; name: string; private: number }>(
        "SELECT key, name, private FROM teams WHERE id IN (SELECT value FROM json_each($t)) ORDER BY key",
        { t: JSON.stringify(ids) },
    );
    return {
        workspace: workspaceJson(ctx, v.workspace),
        viewer: v.user
            ? { ...memberJson(v.user, true), scopes: [...v.scopes], via: v.via }
            : {
                  handle: "operator",
                  name: "Operator",
                  kind: "operator",
                  role: "admin",
                  email: null,
                  disabled: false,
                  hasPassword: false,
                  scopes: [...SCOPES],
                  via: "operator",
              },
        teams: teams.map((t) => ({ key: t.key, name: t.name, private: t.private === 1 })),
    };
}

export function listMembers(ctx: Ctx, v: Viewer) {
    const rows = ctx.db.all<UserRow>(
        "SELECT * FROM users WHERE workspace_id = $w ORDER BY kind DESC, name COLLATE NOCASE",
        { w: v.workspace.id },
    );
    return {
        members: rows.map((u) => memberJson(u, isAdmin(v) || u.id === v.user?.id)),
    };
}

function role(value: unknown): UserRow["role"] {
    const r = String(value ?? "member");
    if (r !== "admin" && r !== "member" && r !== "viewer") throw badRequest("unknown role");
    return r;
}

export function invitePerson(ctx: Ctx, v: Viewer, p: P) {
    const address = email(p.email);
    if (
        ctx.db.get("SELECT 1 FROM users WHERE workspace_id = $w AND email = $e", {
            w: v.workspace.id,
            e: address,
        })
    )
        throw conflict(`${address} is already a member`);
    const name = line(p.name, "name", 1, 80);
    const h = p.handle ? handle(p.handle) : freeHandle(ctx, v.workspace.id, address);
    if (
        p.handle &&
        ctx.db.get("SELECT 1 FROM users WHERE workspace_id = $w AND handle = $h", {
            w: v.workspace.id,
            h,
        })
    )
        throw conflict(`the handle ${h} is taken`);
    const r = role(p.role);
    const { id } = ctx.db.run(
        `INSERT INTO users (workspace_id, kind, handle, name, email, role, created_at)
         VALUES ($w, 'person', $h, $n, $e, $r, $now)`,
        { w: v.workspace.id, h, n: name, e: address, r, now: ctx.now() },
    );
    audit(ctx, v, v.workspace.id, "member.invite", h, { role: r });
    return {
        member: memberJson(userById(ctx, id) as UserRow, true),
        url: inviteUrl(ctx, v.workspace, ctx.auth.createInvite(id)),
    };
}

function activeAdmins(ctx: Ctx, workspaceId: number): number {
    return (
        ctx.db.get<{ n: number }>(
            "SELECT COUNT(*) AS n FROM users WHERE workspace_id = $w AND role = 'admin' AND disabled_at IS NULL",
            { w: workspaceId },
        ) as { n: number }
    ).n;
}

export function updateMember(ctx: Ctx, v: Viewer, p: P) {
    const u = userByHandle(ctx, v, p.user);
    const changes: Record<string, unknown> = {};
    let nextRole = u.role;
    if (p.role !== undefined) {
        nextRole = role(p.role);
        if (u.kind === "agent" && nextRole === "admin") throw badRequest("agents can't be admins");
        changes.role = nextRole;
    }
    const disable = p.disabled === true && u.disabled_at === null;
    const enable = p.disabled === false && u.disabled_at !== null;
    const losesAdmin =
        u.role === "admin" && u.disabled_at === null && (nextRole !== "admin" || disable);
    if (losesAdmin && activeAdmins(ctx, v.workspace.id) <= 1)
        throw conflict("the workspace needs at least one admin");
    if (p.name !== undefined) changes.name = line(p.name, "name", 1, 80);
    if (disable) changes.disabled = true;
    if (enable) changes.disabled = false;
    ctx.db.run(
        `UPDATE users SET role = $r, name = $n,
            disabled_at = CASE WHEN $dis = 1 THEN $now WHEN $en = 1 THEN NULL ELSE disabled_at END
         WHERE id = $id`,
        {
            id: u.id,
            r: nextRole,
            n: (changes.name as string | undefined) ?? u.name,
            dis: disable ? 1 : 0,
            en: enable ? 1 : 0,
            now: ctx.now(),
        },
    );
    if (disable || nextRole !== u.role) ctx.auth.endAllSessions(u.id);
    audit(ctx, v, v.workspace.id, "member.update", u.handle, changes);
    return { member: memberJson(userById(ctx, u.id) as UserRow, true) };
}

export function resetPassword(ctx: Ctx, v: Viewer, p: P) {
    const u = userByHandle(ctx, v, p.user);
    if (u.kind !== "person") throw badRequest("agents have no password; give them a token");
    ctx.db.run("UPDATE users SET password_hash = NULL WHERE id = $id", { id: u.id });
    ctx.auth.endAllSessions(u.id);
    audit(ctx, v, v.workspace.id, "member.reset_password", u.handle);
    return {
        member: memberJson(userById(ctx, u.id) as UserRow, true),
        url: inviteUrl(ctx, v.workspace, ctx.auth.createInvite(u.id)),
    };
}

export function createAgent(ctx: Ctx, v: Viewer, p: P) {
    const h = handle(p.handle);
    if (
        ctx.db.get("SELECT 1 FROM users WHERE workspace_id = $w AND handle = $h", {
            w: v.workspace.id,
            h,
        })
    )
        throw conflict(`the handle ${h} is taken`);
    const { id } = ctx.db.run(
        `INSERT INTO users (workspace_id, kind, handle, name, role, created_at)
         VALUES ($w, 'agent', $h, $n, 'member', $now)`,
        { w: v.workspace.id, h, n: line(p.name, "name", 1, 80), now: ctx.now() },
    );
    for (const key of (p.teams as string[] | undefined) ?? []) {
        const team = visibleTeam(ctx, v, key);
        ctx.db.run("INSERT OR IGNORE INTO team_members (team_id, user_id) VALUES ($t, $u)", {
            t: team.id,
            u: id,
        });
    }
    audit(ctx, v, v.workspace.id, "agent.create", h, { teams: p.teams ?? [] });
    return { member: memberJson(userById(ctx, id) as UserRow, true) };
}

export function updateProfile(ctx: Ctx, v: Viewer, p: P) {
    const u = v.user;
    if (u === null) throw badRequest("the operator has no profile");
    if (p.name !== undefined)
        ctx.db.run("UPDATE users SET name = $n WHERE id = $id", {
            id: u.id,
            n: line(p.name, "name", 1, 80),
        });
    if (p.password !== undefined) {
        if (!checkPassword(String(p.currentPassword ?? ""), u.password_hash))
            throw forbidden("your current password is not right");
        const password = String(p.password);
        if (password.length < MIN_PASSWORD)
            throw badRequest(`a password needs at least ${MIN_PASSWORD} characters`);
        ctx.db.run("UPDATE users SET password_hash = $h WHERE id = $id", {
            id: u.id,
            h: hashPassword(password),
        });
        ctx.auth.endAllSessions(u.id);
        audit(ctx, v, v.workspace.id, "member.change_password", u.handle);
    }
    return { member: memberJson(userById(ctx, u.id) as UserRow, true) };
}

// --- sign-in --------------------------------------------------------------------------------

/** Checks an address and password; the person's ID, or null. Limited per address and per IP. */
export function signIn(
    ctx: Ctx,
    w: WorkspaceRow,
    address: string,
    password: string,
    ip: string,
): number | null {
    ctx.limiter.take("signInIp", ipKey(ip));
    const e = address.trim().toLowerCase().slice(0, 254);
    ctx.limiter.take("signInEmail", `${w.id}:${e}`);
    const u = ctx.db.get<UserRow>(
        "SELECT * FROM users WHERE workspace_id = $w AND email = $e AND kind = 'person' AND disabled_at IS NULL",
        { w: w.id, e },
    );
    const ok = checkPassword(password.slice(0, 200), u?.password_hash ?? null) && u !== undefined;
    audit(ctx, null, w.id, ok ? "session.sign_in" : "session.sign_in_failed", e, { ip });
    return ok && u ? u.id : null;
}

/** Sets a password through a one-time link; the person's ID, or null if the link is no good. */
export function acceptInvite(
    ctx: Ctx,
    w: WorkspaceRow,
    token: string,
    password: string,
    ip: string,
): number | null {
    ctx.limiter.take("inviteIp", ipKey(ip));
    if (password.length < MIN_PASSWORD)
        throw badRequest(`a password needs at least ${MIN_PASSWORD} characters`);
    if (password.length > 200) throw badRequest("that password is too long");
    return ctx.db.tx(() => {
        const userId = ctx.auth.peekInvite(token);
        const u = userId === null ? null : userById(ctx, userId);
        if (u === null || u.workspace_id !== w.id || u.disabled_at !== null) return null;
        if (ctx.auth.consumeInvite(token) === null) return null;
        ctx.db.run("UPDATE users SET password_hash = $h WHERE id = $id", {
            id: u.id,
            h: hashPassword(password),
        });
        ctx.auth.endAllSessions(u.id);
        audit(ctx, null, w.id, "member.set_password", u.handle, { ip });
        return u.id;
    });
}

// --- API tokens -----------------------------------------------------------------------------

interface TokenRow {
    id: number;
    label: string;
    scopes: string;
    teams: string | null;
    created_at: number;
    expires_at: number | null;
    last_used_at: number | null;
    handle: string;
}

function tokenJson(ctx: Ctx, t: TokenRow) {
    const ids = t.teams === null ? null : (JSON.parse(t.teams) as number[]);
    const keys =
        ids === null
            ? null
            : ctx.db
                  .all<{ key: string }>(
                      "SELECT key FROM teams WHERE id IN (SELECT value FROM json_each($t)) ORDER BY key",
                      { t: JSON.stringify(ids) },
                  )
                  .map((r) => r.key);
    return {
        id: t.id,
        label: t.label,
        user: t.handle,
        scopes: t.scopes.split(" ").filter(Boolean),
        teams: keys,
        createdAt: iso(t.created_at),
        expiresAt: iso(t.expires_at),
        lastUsedAt: iso(t.last_used_at),
    };
}

export function listTokens(ctx: Ctx, v: Viewer) {
    const rows = ctx.db.all<TokenRow>(
        `SELECT t.*, u.handle FROM api_tokens t JOIN users u ON u.id = t.user_id
         WHERE u.workspace_id = $w AND ($all = 1 OR t.user_id = $me) ORDER BY t.id`,
        { w: v.workspace.id, all: isAdmin(v) ? 1 : 0, me: v.user?.id ?? 0 },
    );
    return { tokens: rows.map((t) => tokenJson(ctx, t)) };
}

/** A viewer as `user` would be, to check which teams a token for them may name. */
function viewerFor(v: Viewer, user: UserRow): Viewer {
    return {
        ...v,
        user,
        operator: false,
        scopes: new Set(ROLE_SCOPES[user.role]),
        tokenTeams: null,
        via: "session",
    };
}

export function createToken(ctx: Ctx, v: Viewer, p: P) {
    let owner: UserRow;
    if (p.user !== undefined) {
        owner = userByHandle(ctx, v, p.user);
        if (!v.operator && owner.id !== v.user?.id) {
            if (!isAdmin(v)) throw forbidden("only admins can create tokens for agents");
            // Admins mint tokens for agents only; a token for another person would let them act
            // as that person.
            if (owner.kind !== "agent") throw forbidden("tokens for people are made by themselves");
        }
    } else if (v.user) {
        owner = v.user;
    } else {
        throw badRequest("say which member the token is for (user)");
    }
    if (owner.disabled_at !== null) throw conflict(`${owner.handle} is disabled`);
    const scopes = [...new Set((p.scopes as string[]).map((s) => s.trim()))];
    if (scopes.length === 0) throw badRequest("a token needs at least one scope");
    for (const s of scopes) {
        if (!(SCOPES as readonly string[]).includes(s)) throw badRequest(`unknown scope ${s}`);
        if (!ROLE_SCOPES[owner.role].includes(s as Scope))
            throw forbidden(`${owner.handle}'s role does not allow the ${s} scope`);
    }
    let teams: number[] | null = null;
    if (p.teams !== undefined && (p.teams as string[]).length > 0) {
        const as = viewerFor(v, owner);
        teams = (p.teams as string[]).map((key) => visibleTeam(ctx, as, key).id);
    }
    const days = p.expiresInDays as number | undefined;
    const label = line(p.label, "label", 1, 80);
    const { id, token } = ctx.auth.createApiToken({
        userId: owner.id,
        label,
        scopes,
        teams,
        createdBy: v.user?.id ?? null,
        expiresAt: days === undefined ? null : ctx.now() + days * 86_400_000,
    });
    audit(ctx, v, v.workspace.id, "token.create", owner.handle, { id, label, scopes, teams });
    const row = ctx.db.get<TokenRow>(
        "SELECT t.*, u.handle FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.id = $id",
        { id },
    ) as TokenRow;
    return { ...tokenJson(ctx, row), token };
}

export function revokeToken(ctx: Ctx, v: Viewer, p: P) {
    const row = ctx.db.get<{ id: number; user_id: number; handle: string }>(
        `SELECT t.id, t.user_id, u.handle FROM api_tokens t JOIN users u ON u.id = t.user_id
         WHERE t.id = $id AND u.workspace_id = $w`,
        { id: p.token as number, w: v.workspace.id },
    );
    if (row === undefined || (!isAdmin(v) && row.user_id !== v.user?.id))
        throw notFound("no such token");
    ctx.db.run("DELETE FROM api_tokens WHERE id = $id", { id: row.id });
    audit(ctx, v, v.workspace.id, "token.revoke", row.handle, { id: row.id });
    return { removed: row.id };
}

export function listAudit(ctx: Ctx, v: Viewer, p: P) {
    const rows = ctx.db.all<{
        id: number;
        actor: string;
        action: string;
        target: string;
        detail: string;
        ip: string | null;
        created_at: number;
    }>(
        `SELECT * FROM audit WHERE workspace_id = $w AND ($before = 0 OR id < $before)
         ORDER BY id DESC LIMIT $limit`,
        { w: v.workspace.id, before: (p.before as number) ?? 0, limit: (p.limit as number) ?? 100 },
    );
    return {
        entries: rows.map((r) => ({
            id: r.id,
            actor: r.actor,
            action: r.action,
            target: r.target,
            detail: JSON.parse(r.detail) as unknown,
            ip: r.ip,
            at: iso(r.created_at),
        })),
    };
}
