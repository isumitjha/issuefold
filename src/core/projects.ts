import { ApiError, badRequest, conflict, forbidden, notFound } from "../errors.ts";
import { BY_NAME, PROJECT_STATUSES } from "../operations.ts";
import {
    type Ctx,
    date,
    isAdmin,
    isNone,
    iso,
    line,
    type P,
    text,
    userByHandle,
    type Viewer,
    visibleIssue,
    visibleTeamIds,
} from "./context.ts";

interface ProjectRow {
    id: number;
    workspace_id: number;
    name: string;
    description: string;
    status: string;
    lead_id: number | null;
    target_date: string | null;
    created_at: number;
    updated_at: number;
}

/** Counts by state type, over the issues the viewer may see. */
function progress(ctx: Ctx, v: Viewer, where: string, id: number) {
    const r = ctx.db.get<{ issues: number; started: number; done: number; canceled: number }>(
        `SELECT COUNT(*) AS issues, COALESCE(SUM(s.type = 'started'), 0) AS started,
            COALESCE(SUM(s.type = 'done'), 0) AS done, COALESCE(SUM(s.type = 'canceled'), 0) AS canceled
         FROM issues i JOIN states s ON s.id = i.state_id
         WHERE ${where} = $id AND i.team_id IN (SELECT value FROM json_each($t))`,
        { id, t: JSON.stringify(visibleTeamIds(ctx, v)) },
    ) as { issues: number; started: number; done: number; canceled: number };
    return r;
}

function projectJson(ctx: Ctx, v: Viewer, p: ProjectRow) {
    const milestones = ctx.db.all<{ id: number; name: string; target_date: string | null }>(
        "SELECT id, name, target_date FROM milestones WHERE project_id = $p ORDER BY target_date IS NULL, target_date, id",
        { p: p.id },
    );
    return {
        id: p.id,
        name: p.name,
        description: p.description,
        status: p.status,
        lead:
            p.lead_id === null
                ? null
                : (ctx.db.get<{ handle: string }>("SELECT handle FROM users WHERE id = $id", {
                      id: p.lead_id,
                  })?.handle ?? null),
        targetDate: p.target_date,
        url: `${ctx.baseUrl}/${v.workspace.slug}/project/${p.id}`,
        progress: progress(ctx, v, "i.project_id", p.id),
        milestones: milestones.map((m) => ({
            name: m.name,
            targetDate: m.target_date,
            progress: progress(ctx, v, "i.milestone_id", m.id),
        })),
        updatedAt: iso(p.updated_at),
    };
}

function project(ctx: Ctx, v: Viewer, id: unknown): ProjectRow {
    const p = ctx.db.get<ProjectRow>(
        "SELECT * FROM projects WHERE id = $id AND workspace_id = $w",
        {
            id: Number(id),
            w: v.workspace.id,
        },
    );
    if (p === undefined) throw notFound("no such project");
    return p;
}

export function listProjects(ctx: Ctx, v: Viewer) {
    const rows = ctx.db.all<ProjectRow>(
        `SELECT * FROM projects WHERE workspace_id = $w
         ORDER BY status IN ('completed', 'canceled'), target_date IS NULL, target_date, name`,
        { w: v.workspace.id },
    );
    return { projects: rows.map((p) => projectJson(ctx, v, p)) };
}

function status(value: unknown): string {
    const s = String(value);
    if (!(PROJECT_STATUSES as readonly string[]).includes(s)) throw badRequest("unknown status");
    return s;
}

export function insertProject(
    ctx: Ctx,
    workspaceId: number,
    name: string,
    fields: Partial<ProjectRow> = {},
): number {
    if (
        ctx.db.get("SELECT 1 FROM projects WHERE workspace_id = $w AND name = $n", {
            w: workspaceId,
            n: name,
        })
    )
        throw conflict(`a project called ${name} exists`);
    const now = ctx.now();
    return ctx.db.run(
        `INSERT INTO projects (workspace_id, name, description, status, lead_id, target_date, created_at, updated_at)
         VALUES ($w, $n, $d, $s, $l, $t, $now, $now)`,
        {
            w: workspaceId,
            n: name,
            d: fields.description ?? "",
            s: fields.status ?? "planned",
            l: fields.lead_id ?? null,
            t: fields.target_date ?? null,
            now,
        },
    ).id;
}

export function createProject(ctx: Ctx, v: Viewer, p: P) {
    const id = insertProject(ctx, v.workspace.id, line(p.name, "name", 1, 80), {
        description: p.description === undefined ? "" : text(p.description, "description", 20_000),
        status: p.status === undefined ? "planned" : status(p.status),
        lead_id: p.lead === undefined ? null : userByHandle(ctx, v, p.lead).id,
        target_date: p.targetDate === undefined ? null : date(p.targetDate, "targetDate"),
    });
    return { project: projectJson(ctx, v, project(ctx, v, id)) };
}

export function updateProject(ctx: Ctx, v: Viewer, p: P) {
    const row = project(ctx, v, p.project);
    const set: Record<string, string | number | null> = {};
    if (p.name !== undefined) {
        set.name = line(p.name, "name", 1, 80);
        const clash = ctx.db.get<{ id: number }>(
            "SELECT id FROM projects WHERE workspace_id = $w AND name = $n",
            { w: v.workspace.id, n: set.name },
        );
        if (clash && clash.id !== row.id) throw conflict(`a project called ${set.name} exists`);
    }
    if (p.description !== undefined) set.description = text(p.description, "description", 20_000);
    if (p.status !== undefined) set.status = status(p.status);
    if (p.lead !== undefined) set.lead_id = isNone(p.lead) ? null : userByHandle(ctx, v, p.lead).id;
    if (p.targetDate !== undefined)
        set.target_date = isNone(p.targetDate) ? null : date(p.targetDate, "targetDate");
    const cols = Object.keys(set);
    if (cols.length > 0)
        ctx.db.run(
            `UPDATE projects SET ${cols.map((c) => `${c} = $${c}`).join(", ")}, updated_at = $now WHERE id = $id`,
            { ...set, id: row.id, now: ctx.now() },
        );
    return { project: projectJson(ctx, v, project(ctx, v, row.id)) };
}

export function createMilestone(ctx: Ctx, v: Viewer, p: P) {
    const row = project(ctx, v, p.project);
    const name = line(p.name, "name", 1, 80);
    if (
        ctx.db.get("SELECT 1 FROM milestones WHERE project_id = $p AND name = $n", {
            p: row.id,
            n: name,
        })
    )
        throw conflict(`the project already has a milestone called ${name}`);
    ctx.db.run(
        "INSERT INTO milestones (project_id, name, target_date, created_at) VALUES ($p, $n, $t, $now)",
        {
            p: row.id,
            n: name,
            t: p.targetDate === undefined ? null : date(p.targetDate, "targetDate"),
            now: ctx.now(),
        },
    );
    return { project: projectJson(ctx, v, row) };
}

export function getProject(ctx: Ctx, v: Viewer, p: P) {
    return { project: projectJson(ctx, v, project(ctx, v, p.project)) };
}

// --- saved views ----------------------------------------------------------------------------

const FILTERS = new Set(
    (BY_NAME.get("listIssues")?.params ?? [])
        .map((x) => x.name)
        .filter((n) => !["workspace", "limit", "offset"].includes(n)),
);

/** A listIssues query string with only known filters, normalised. */
export function viewFilters(value: unknown): string {
    const raw = String(value).trim().replace(/^\?/, "");
    const params = new URLSearchParams(raw);
    const out = new URLSearchParams();
    for (const [k, val] of params) {
        if (!FILTERS.has(k)) throw badRequest(`unknown filter ${k}`);
        out.append(k, val);
    }
    return out.toString();
}

export function listViews(ctx: Ctx, v: Viewer) {
    const rows = ctx.db.all<{
        id: number;
        name: string;
        filters: string;
        shared: number;
        owner_id: number;
        handle: string;
    }>(
        `SELECT v.*, u.handle FROM views v JOIN users u ON u.id = v.owner_id
         WHERE v.workspace_id = $w AND (v.shared = 1 OR v.owner_id = $me) ORDER BY v.name COLLATE NOCASE`,
        { w: v.workspace.id, me: v.user?.id ?? 0 },
    );
    const visible = new Set(
        ctx.db
            .all<{ key: string }>(
                "SELECT key FROM teams WHERE id IN (SELECT value FROM json_each($t))",
                { t: JSON.stringify(visibleTeamIds(ctx, v)) },
            )
            .map((t) => t.key.toUpperCase()),
    );
    // Someone else's view that names a team or an issue this viewer can't see would show that
    // key; leave it out.
    const seen = (key: string) => {
        try {
            visibleIssue(ctx, v, key);
            return true;
        } catch (err) {
            if (err instanceof ApiError) return false;
            throw err;
        }
    };
    const shown = rows.filter((r) => {
        if (r.owner_id === v.user?.id) return true;
        const f = new URLSearchParams(r.filters);
        return (
            f.getAll("team").every((t) => visible.has(t.toUpperCase())) &&
            f.getAll("parent").every(seen)
        );
    });
    return {
        views: shown.map((r) => ({
            id: r.id,
            name: r.name,
            filters: r.filters,
            shared: r.shared === 1,
            owner: r.handle,
            mine: r.owner_id === v.user?.id,
        })),
    };
}

export function createView(ctx: Ctx, v: Viewer, p: P) {
    if (v.user === null) throw badRequest("the operator has no views; sign in");
    if (p.shared === true && !v.scopes.has("write"))
        throw forbidden("sharing a view needs the write scope");
    const name = line(p.name, "name", 1, 80);
    const filters = viewFilters(p.filters);
    const { id } = ctx.db.run(
        "INSERT INTO views (workspace_id, owner_id, name, filters, shared, created_at) VALUES ($w, $o, $n, $f, $s, $now)",
        {
            w: v.workspace.id,
            o: v.user.id,
            n: name,
            f: filters,
            s: p.shared === true ? 1 : 0,
            now: ctx.now(),
        },
    );
    return {
        view: { id, name, filters, shared: p.shared === true, owner: v.user.handle, mine: true },
    };
}

export function deleteView(ctx: Ctx, v: Viewer, p: P) {
    const row = ctx.db.get<{ id: number; owner_id: number; shared: number }>(
        "SELECT id, owner_id, shared FROM views WHERE id = $id AND workspace_id = $w",
        { id: p.view as number, w: v.workspace.id },
    );
    if (row === undefined || (row.owner_id !== v.user?.id && row.shared !== 1))
        throw notFound("no such view");
    if (row.owner_id !== v.user?.id && !isAdmin(v))
        throw forbidden("only its owner or an admin can delete a view");
    ctx.db.run("DELETE FROM views WHERE id = $id", { id: row.id });
    return { removed: 1 };
}
