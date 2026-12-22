import { createHash } from "node:crypto";
import { badRequest, conflict, notFound } from "../errors.ts";
import { PRIORITIES, STATE_TYPES, type StateType } from "../operations.ts";
import {
    activity,
    audit,
    CLOSED_TYPES,
    type Ctx,
    date,
    line,
    type P,
    type StateRow,
    stateByName,
    type TeamRow,
    teamStates,
    text,
    userByHandle,
    type Viewer,
    visibleTeam,
    visibleTeamIds,
} from "./context.ts";

export const DEFAULT_STATES: [string, StateType][] = [
    ["Backlog", "backlog"],
    ["Todo", "unstarted"],
    ["In Progress", "started"],
    ["In Review", "started"],
    ["Done", "done"],
    ["Canceled", "canceled"],
];

const TEAM_KEY = /^[A-Z][A-Z0-9]{1,6}$/;

export function teamJson(ctx: Ctx, t: TeamRow) {
    const states = ctx.db.all<StateRow & { issues: number }>(
        `SELECT s.*, (SELECT COUNT(*) FROM issues i WHERE i.state_id = s.id) AS issues
         FROM states s WHERE s.team_id = $t ORDER BY s.position, s.id`,
        { t: t.id },
    );
    const members = ctx.db.all<{ handle: string }>(
        `SELECT u.handle FROM team_members m JOIN users u ON u.id = m.user_id
         WHERE m.team_id = $t ORDER BY u.handle`,
        { t: t.id },
    );
    return {
        key: t.key,
        name: t.name,
        private: t.private === 1,
        members: members.map((m) => m.handle),
        states: states.map((s) => ({
            name: s.name,
            type: s.type,
            position: s.position,
            issues: s.issues,
        })),
        cycles: t.cycle_weeks === null ? null : { weeks: t.cycle_weeks, start: t.cycle_start },
        claimHours: t.claim_hours,
    };
}

export function listTeams(ctx: Ctx, v: Viewer) {
    const teams = ctx.db.all<TeamRow>(
        "SELECT * FROM teams WHERE id IN (SELECT value FROM json_each($t)) ORDER BY key",
        { t: JSON.stringify(visibleTeamIds(ctx, v)) },
    );
    return { teams: teams.map((t) => teamJson(ctx, t)) };
}

function addStates(ctx: Ctx, teamId: number, states: [string, StateType][]): void {
    states.forEach(([name, type], i) => {
        ctx.db.run(
            "INSERT INTO states (team_id, name, type, position) VALUES ($t, $n, $type, $p)",
            { t: teamId, n: name, type, p: i + 1 },
        );
    });
}

/** Creates a team; importers pass their own states. */
export function insertTeam(
    ctx: Ctx,
    workspaceId: number,
    key: string,
    name: string,
    isPrivate: boolean,
    states: [string, StateType][] = DEFAULT_STATES,
): TeamRow {
    if (!TEAM_KEY.test(key))
        throw badRequest("key must be 2 to 7 capital letters and digits, starting with a letter");
    if (
        ctx.db.get("SELECT 1 FROM teams WHERE workspace_id = $w AND key = $k", {
            w: workspaceId,
            k: key,
        })
    )
        throw conflict(`a team with the key ${key} exists`);
    const { id } = ctx.db.run(
        "INSERT INTO teams (workspace_id, key, name, private, created_at) VALUES ($w, $k, $n, $p, $now)",
        { w: workspaceId, k: key, n: name, p: isPrivate ? 1 : 0, now: ctx.now() },
    );
    addStates(ctx, id, states);
    return ctx.db.get<TeamRow>("SELECT * FROM teams WHERE id = $id", { id }) as TeamRow;
}

export function createTeam(ctx: Ctx, v: Viewer, p: P) {
    const key = String(p.key).trim().toUpperCase();
    const team = insertTeam(
        ctx,
        v.workspace.id,
        key,
        line(p.name, "name", 1, 80),
        p.private === true,
    );
    for (const h of (p.members as string[] | undefined) ?? []) {
        const u = userByHandle(ctx, v, h);
        ctx.db.run("INSERT OR IGNORE INTO team_members (team_id, user_id) VALUES ($t, $u)", {
            t: team.id,
            u: u.id,
        });
    }
    audit(ctx, v, v.workspace.id, "team.create", key, { private: p.private === true });
    return { team: teamJson(ctx, team) };
}

function reload(ctx: Ctx, t: TeamRow): TeamRow {
    return ctx.db.get<TeamRow>("SELECT * FROM teams WHERE id = $id", { id: t.id }) as TeamRow;
}

export function updateTeam(ctx: Ctx, v: Viewer, p: P) {
    const t = visibleTeam(ctx, v, p.team);
    const changes: Record<string, unknown> = {};
    if (p.name !== undefined) {
        changes.name = line(p.name, "name", 1, 80);
        ctx.db.run("UPDATE teams SET name = $n WHERE id = $id", {
            id: t.id,
            n: changes.name as string,
        });
    }
    if (p.private !== undefined) {
        changes.private = p.private === true;
        ctx.db.run("UPDATE teams SET private = $p WHERE id = $id", {
            id: t.id,
            p: p.private === true ? 1 : 0,
        });
    }
    if (p.claimHours !== undefined) {
        changes.claimHours = p.claimHours;
        ctx.db.run("UPDATE teams SET claim_hours = $h WHERE id = $id", {
            id: t.id,
            h: p.claimHours as number,
        });
    }
    if (p.cycleStart !== undefined) {
        changes.cycleStart = date(p.cycleStart, "cycleStart");
        ctx.db.run("UPDATE teams SET cycle_start = $s WHERE id = $id", {
            id: t.id,
            s: changes.cycleStart as string,
        });
    }
    if (p.cycleWeeks !== undefined) {
        const weeks = p.cycleWeeks as number;
        changes.cycleWeeks = weeks;
        if (weeks === 0) {
            ctx.db.run("UPDATE teams SET cycle_weeks = NULL WHERE id = $id", { id: t.id });
            // Cycles that have not started are dropped; their issues keep no cycle.
            ctx.db.run("DELETE FROM cycles WHERE team_id = $t AND starts_on > $today", {
                t: t.id,
                today: today(ctx),
            });
        } else {
            ctx.db.run(
                "UPDATE teams SET cycle_weeks = $w, cycle_start = COALESCE(cycle_start, $today) WHERE id = $id",
                { id: t.id, w: weeks, today: today(ctx) },
            );
            redateUpcoming(ctx, reload(ctx, t));
        }
    }
    maintainTeam(ctx, reload(ctx, t));
    audit(ctx, v, v.workspace.id, "team.update", t.key, changes);
    return { team: teamJson(ctx, reload(ctx, t)) };
}

export function addTeamMember(ctx: Ctx, v: Viewer, p: P) {
    const t = visibleTeam(ctx, v, p.team);
    const u = userByHandle(ctx, v, p.user);
    ctx.db.run("INSERT OR IGNORE INTO team_members (team_id, user_id) VALUES ($t, $u)", {
        t: t.id,
        u: u.id,
    });
    audit(ctx, v, v.workspace.id, "team.add_member", t.key, { user: u.handle });
    return { team: teamJson(ctx, t) };
}

export function removeTeamMember(ctx: Ctx, v: Viewer, p: P) {
    const t = visibleTeam(ctx, v, p.team);
    const u = userByHandle(ctx, v, p.user);
    ctx.db.run("DELETE FROM team_members WHERE team_id = $t AND user_id = $u", {
        t: t.id,
        u: u.id,
    });
    audit(ctx, v, v.workspace.id, "team.remove_member", t.key, { user: u.handle });
    return { team: teamJson(ctx, t) };
}

// --- workflow states ------------------------------------------------------------------------

/** Puts the states in order, `moved` at `position` (from 1), and numbers them 1, 2, 3… */
function reorder(ctx: Ctx, teamId: number, moved: number | null, position: number | null): void {
    const states = teamStates(ctx, teamId).filter((s) => s.id !== moved);
    if (moved !== null) {
        const at = Math.min(Math.max((position ?? states.length + 1) - 1, 0), states.length);
        states.splice(at, 0, { id: moved } as StateRow);
    }
    states.forEach((s, i) => {
        ctx.db.run("UPDATE states SET position = $p WHERE id = $id", { id: s.id, p: i + 1 });
    });
}

function stateName(ctx: Ctx, teamId: number, value: unknown, except: number | null): string {
    const name = line(value, "name", 1, 40);
    const clash = ctx.db.get<{ id: number }>(
        "SELECT id FROM states WHERE team_id = $t AND name = $n",
        { t: teamId, n: name },
    );
    if (clash && clash.id !== except) throw conflict(`the team already has a state called ${name}`);
    return name;
}

export function createState(ctx: Ctx, v: Viewer, p: P) {
    const t = visibleTeam(ctx, v, p.team);
    const type = String(p.type) as StateType;
    if (!STATE_TYPES.includes(type)) throw badRequest("unknown state type");
    const { id } = ctx.db.run(
        "INSERT INTO states (team_id, name, type, position) VALUES ($t, $n, $type, 1000)",
        { t: t.id, n: stateName(ctx, t.id, p.name, null), type },
    );
    reorder(ctx, t.id, id, (p.position as number | undefined) ?? null);
    audit(ctx, v, v.workspace.id, "state.create", t.key, { name: p.name, type });
    return { team: teamJson(ctx, t) };
}

export function updateState(ctx: Ctx, v: Viewer, p: P) {
    const t = visibleTeam(ctx, v, p.team);
    const s = stateByName(ctx, t.id, p.state);
    if (p.name !== undefined)
        ctx.db.run("UPDATE states SET name = $n WHERE id = $id", {
            id: s.id,
            n: stateName(ctx, t.id, p.name, s.id),
        });
    if (p.position !== undefined) reorder(ctx, t.id, s.id, p.position as number);
    return { team: teamJson(ctx, t) };
}

/**
 * Deletes a state. Its issues move to `moveTo` first. A workflow always keeps a state for work
 * that is not started yet (backlog or unstarted) and a done state.
 */
export function deleteState(ctx: Ctx, v: Viewer, p: P) {
    const t = visibleTeam(ctx, v, p.team);
    const s = stateByName(ctx, t.id, p.state);
    const rest = teamStates(ctx, t.id).filter((x) => x.id !== s.id);
    if (!rest.some((x) => x.type === "backlog" || x.type === "unstarted"))
        throw conflict("a workflow needs a backlog or unstarted state");
    if (!rest.some((x) => x.type === "done")) throw conflict("a workflow needs a done state");
    const used = ctx.db.all<{ id: number }>("SELECT id FROM issues WHERE state_id = $s", {
        s: s.id,
    });
    if (used.length > 0) {
        if (p.moveTo === undefined)
            throw conflict(`${used.length} issues are in ${s.name}; say where they move (moveTo)`);
        const target = stateByName(ctx, t.id, p.moveTo);
        if (target.id === s.id) throw badRequest("moveTo must be another state");
        for (const { id } of used) setState(ctx, v, id, target, null);
    }
    ctx.db.run("DELETE FROM states WHERE id = $id", { id: s.id });
    reorder(ctx, t.id, null, null);
    audit(ctx, v, v.workspace.id, "state.delete", t.key, { name: s.name, moved: used.length });
    return { team: teamJson(ctx, t) };
}

/**
 * Moves an issue to a state, keeping its timestamps right: started, completed and canceled are
 * set when it enters such a state and cleared when it goes back. Records the change.
 */
export function setState(
    ctx: Ctx,
    v: Viewer | null,
    issueId: number,
    to: StateRow,
    label: string | null,
): boolean {
    const from = ctx.db.get<StateRow>(
        "SELECT s.* FROM states s JOIN issues i ON i.state_id = s.id WHERE i.id = $id",
        { id: issueId },
    ) as StateRow;
    if (from.id === to.id) return false;
    const now = ctx.now();
    const started = to.type === "started" || CLOSED_TYPES.has(to.type);
    ctx.db.run(
        `UPDATE issues SET state_id = $s, updated_at = $now,
            started_at = CASE WHEN $started = 1 THEN COALESCE(started_at, $now) ELSE NULL END,
            completed_at = CASE WHEN $type = 'done' THEN COALESCE(completed_at, $now) ELSE NULL END,
            canceled_at = CASE WHEN $type = 'canceled' THEN COALESCE(canceled_at, $now) ELSE NULL END
         WHERE id = $id`,
        { id: issueId, s: to.id, now, started: started ? 1 : 0, type: to.type },
    );
    activity(ctx, v, issueId, "state", { from: from.name, to: to.name }, label ?? undefined);
    return true;
}

// --- labels ---------------------------------------------------------------------------------

const PALETTE = [
    "#5e6ad2",
    "#26a269",
    "#c64600",
    "#a51d2d",
    "#986a44",
    "#1c71d8",
    "#813d9c",
    "#2a7f86",
];

export function listLabels(ctx: Ctx, v: Viewer) {
    const rows = ctx.db.all<{ name: string; color: string; issues: number }>(
        `SELECT l.name, l.color, (SELECT COUNT(*) FROM issue_labels il JOIN issues i ON i.id = il.issue_id
            WHERE il.label_id = l.id AND i.team_id IN (SELECT value FROM json_each($t))) AS issues
         FROM labels l WHERE l.workspace_id = $w ORDER BY l.name`,
        { w: v.workspace.id, t: JSON.stringify(visibleTeamIds(ctx, v)) },
    );
    return { labels: rows };
}

export function ensureLabel(ctx: Ctx, workspaceId: number, name: string, color?: string): number {
    const found = ctx.db.get<{ id: number }>(
        "SELECT id FROM labels WHERE workspace_id = $w AND name = $n",
        { w: workspaceId, n: name },
    );
    if (found) return found.id;
    const pick =
        PALETTE[
            (createHash("sha256").update(name.toLowerCase()).digest()[0] as number) % PALETTE.length
        ];
    return ctx.db.run("INSERT INTO labels (workspace_id, name, color) VALUES ($w, $n, $c)", {
        w: workspaceId,
        n: name,
        c: color ?? (pick as string),
    }).id;
}

export function createLabel(ctx: Ctx, v: Viewer, p: P) {
    const name = line(p.name, "name", 1, 40);
    if (name.includes(",")) throw badRequest("label names can't contain commas");
    if (p.color !== undefined && !/^#[0-9a-f]{6}$/i.test(String(p.color)))
        throw badRequest("color must look like #5e6ad2");
    if (
        ctx.db.get("SELECT 1 FROM labels WHERE workspace_id = $w AND name = $n", {
            w: v.workspace.id,
            n: name,
        })
    )
        throw conflict(`a label called ${name} exists`);
    ensureLabel(ctx, v.workspace.id, name, p.color as string | undefined);
    return {
        label: ctx.db.get(
            "SELECT name, color, 0 AS issues FROM labels WHERE workspace_id = $w AND name = $n",
            {
                w: v.workspace.id,
                n: name,
            },
        ),
    };
}

export function deleteLabel(ctx: Ctx, v: Viewer, p: P) {
    const r = ctx.db.run("DELETE FROM labels WHERE workspace_id = $w AND name = $n", {
        w: v.workspace.id,
        n: String(p.label),
    });
    if (r.changes === 0) throw notFound("no such label");
    audit(ctx, v, v.workspace.id, "label.delete", String(p.label));
    return { removed: r.changes };
}

// --- templates ------------------------------------------------------------------------------

interface TemplateRow {
    id: number;
    team_id: number;
    name: string;
    description: string;
    acceptance: string;
    priority: number;
    labels: string;
    agent_ready: number;
}

/** A template as the API shows it. Labels deleted since it was made are left out. */
function templateJson(ctx: Ctx, t: TemplateRow) {
    const labels = (JSON.parse(t.labels) as string[]).filter(
        (n) =>
            ctx.db.get(
                `SELECT 1 FROM labels WHERE name = $n
                 AND workspace_id = (SELECT workspace_id FROM teams WHERE id = $t)`,
                { n, t: t.team_id },
            ) !== undefined,
    );
    return {
        name: t.name,
        description: t.description,
        acceptance: t.acceptance,
        priority: PRIORITIES[t.priority] as string,
        labels,
        agentReady: t.agent_ready === 1,
    };
}

export function listTemplates(ctx: Ctx, v: Viewer, p: P) {
    const t = visibleTeam(ctx, v, p.team);
    const rows = ctx.db.all<TemplateRow>(
        "SELECT * FROM templates WHERE team_id = $t ORDER BY name",
        { t: t.id },
    );
    return { templates: rows.map((r) => templateJson(ctx, r)) };
}

export function createTemplate(ctx: Ctx, v: Viewer, p: P) {
    const t = visibleTeam(ctx, v, p.team);
    const name = line(p.name, "name", 1, 80);
    const acceptance = text(p.acceptance ?? "", "acceptance", 20_000);
    if (p.agentReady === true && acceptance === "")
        throw badRequest("an agent-ready template needs acceptance criteria");
    const labels = ((p.labels as string[] | undefined) ?? []).map((n) => {
        const l = ctx.db.get<{ name: string }>(
            "SELECT name FROM labels WHERE workspace_id = $w AND name = $n",
            { w: v.workspace.id, n: n.trim() },
        );
        if (l === undefined) throw badRequest(`no label called ${n}; create it first`);
        return l.name;
    });
    if (
        ctx.db.get("SELECT 1 FROM templates WHERE team_id = $t AND name = $n", { t: t.id, n: name })
    )
        throw conflict(`${t.key} has a template called ${name}`);
    const { id } = ctx.db.run(
        `INSERT INTO templates (team_id, name, description, acceptance, priority, labels, agent_ready, created_at)
         VALUES ($t, $n, $d, $a, $p, $l, $r, $now)`,
        {
            t: t.id,
            n: name,
            d: text(p.description ?? "", "description", 50_000),
            a: acceptance,
            p: PRIORITIES.indexOf((p.priority ?? "none") as (typeof PRIORITIES)[number]),
            l: JSON.stringify([...new Set(labels)]),
            r: p.agentReady === true ? 1 : 0,
            now: ctx.now(),
        },
    );
    audit(ctx, v, v.workspace.id, "template.create", t.key, { name });
    return {
        template: templateJson(
            ctx,
            ctx.db.get<TemplateRow>("SELECT * FROM templates WHERE id = $id", {
                id,
            }) as TemplateRow,
        ),
    };
}

export function deleteTemplate(ctx: Ctx, v: Viewer, p: P) {
    const t = visibleTeam(ctx, v, p.team);
    const r = ctx.db.run("DELETE FROM templates WHERE team_id = $t AND name = $n", {
        t: t.id,
        n: String(p.template).trim(),
    });
    if (r.changes === 0) throw notFound("no such template");
    audit(ctx, v, v.workspace.id, "template.delete", t.key, { name: String(p.template) });
    return { removed: r.changes };
}

/** The fields a template gives a new issue, as createIssue takes them. */
export function templateFields(ctx: Ctx, t: TeamRow, name: unknown) {
    const row = ctx.db.get<TemplateRow>(
        "SELECT * FROM templates WHERE team_id = $t AND name = $n",
        {
            t: t.id,
            n: String(name).trim(),
        },
    );
    if (row === undefined) throw badRequest(`${t.key} has no template called ${String(name)}`);
    return templateJson(ctx, row);
}

// --- cycles ---------------------------------------------------------------------------------

const DAY = 86_400_000;
export const today = (ctx: Ctx) => new Date(ctx.now()).toISOString().slice(0, 10);
const addDays = (d: string, n: number) =>
    new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) =>
    Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY);

export interface CycleRow {
    id: number;
    team_id: number;
    number: number;
    starts_on: string;
    ends_on: string;
    completed_at: number | null;
}

/** How many cycles after the current one are kept ready to plan into. */
const UPCOMING = 2;

/** Gives the cycles that have not started yet the team's current length, back to back. */
function redateUpcoming(ctx: Ctx, t: TeamRow): void {
    const len = (t.cycle_weeks ?? 1) * 7;
    const d = today(ctx);
    const cycles = ctx.db.all<CycleRow>("SELECT * FROM cycles WHERE team_id = $t ORDER BY number", {
        t: t.id,
    });
    let prevEnd: string | null = null;
    for (const c of cycles) {
        if (c.starts_on > d) {
            const start: string = prevEnd ?? c.starts_on;
            ctx.db.run("UPDATE cycles SET starts_on = $s, ends_on = $e WHERE id = $id", {
                id: c.id,
                s: start,
                e: addDays(start, len),
            });
            prevEnd = addDays(start, len);
        } else prevEnd = c.ends_on;
    }
}

/**
 * Keeps a team's cycles going: a current cycle, the next ones to plan into, and roll-over.
 * When a cycle ends, its unfinished issues move to the cycle that follows it.
 */
export function maintainTeam(ctx: Ctx, t: TeamRow): void {
    if (t.cycle_weeks === null) return;
    const len = t.cycle_weeks * 7;
    const d = today(ctx);
    const last = () =>
        ctx.db.get<CycleRow>(
            "SELECT * FROM cycles WHERE team_id = $t ORDER BY number DESC LIMIT 1",
            {
                t: t.id,
            },
        );
    const add = (start: string) => {
        const n = (last()?.number ?? 0) + 1;
        ctx.db.run(
            "INSERT INTO cycles (team_id, number, starts_on, ends_on) VALUES ($t, $n, $s, $e)",
            { t: t.id, n, s: start, e: addDays(start, len) },
        );
    };
    const prev = last();
    if (prev === undefined || prev.ends_on <= d) {
        // The first cycle starts on the team's start date; after a gap (the server was off, or
        // cycles were off), a new run starts on the day that lines up with the old rhythm.
        const anchor = prev?.ends_on ?? t.cycle_start ?? d;
        const behind = Math.max(0, daysBetween(anchor, d));
        const start = addDays(anchor, behind - (behind % len));
        add(start);
    }
    while (
        (
            ctx.db.get<{ n: number }>(
                "SELECT COUNT(*) AS n FROM cycles WHERE team_id = $t AND starts_on > $d",
                {
                    t: t.id,
                    d,
                },
            ) as { n: number }
        ).n < UPCOMING
    ) {
        add((last() as CycleRow).ends_on);
    }
    const ended = ctx.db.all<CycleRow>(
        "SELECT * FROM cycles WHERE team_id = $t AND ends_on <= $d AND completed_at IS NULL ORDER BY number",
        { t: t.id, d },
    );
    for (const c of ended) {
        const next = ctx.db.get<CycleRow>(
            `SELECT * FROM cycles WHERE team_id = $t AND number > $n AND ends_on > $d
             ORDER BY number LIMIT 1`,
            { t: t.id, n: c.number, d },
        ) as CycleRow;
        const open = ctx.db.all<{ id: number }>(
            `SELECT i.id FROM issues i JOIN states s ON s.id = i.state_id
             WHERE i.cycle_id = $c AND s.type NOT IN ('done', 'canceled')`,
            { c: c.id },
        );
        for (const { id } of open) {
            ctx.db.run("UPDATE issues SET cycle_id = $n, updated_at = $now WHERE id = $id", {
                id,
                n: next.id,
                now: ctx.now(),
            });
            activity(
                ctx,
                null,
                id,
                "cycle",
                { from: c.number, to: next.number, rolledOver: true },
                "cycle",
            );
        }
        ctx.db.run("UPDATE cycles SET completed_at = $now WHERE id = $id", {
            id: c.id,
            now: ctx.now(),
        });
    }
}

/** Runs cycle upkeep for every team with cycles. Cheap when nothing is due. */
export function maintainCycles(ctx: Ctx): void {
    for (const t of ctx.db.all<TeamRow>("SELECT * FROM teams WHERE cycle_weeks IS NOT NULL"))
        maintainTeam(ctx, t);
}

/** The cycle a value names for a team: "current", "next" or a number. */
export function cycleFor(ctx: Ctx, t: TeamRow, value: unknown): CycleRow {
    const d = today(ctx);
    const s = String(value).trim().toLowerCase();
    let c: CycleRow | undefined;
    if (s === "current")
        c = ctx.db.get<CycleRow>(
            "SELECT * FROM cycles WHERE team_id = $t AND starts_on <= $d AND ends_on > $d",
            { t: t.id, d },
        );
    else if (s === "next")
        c = ctx.db.get<CycleRow>(
            "SELECT * FROM cycles WHERE team_id = $t AND starts_on > $d ORDER BY number LIMIT 1",
            { t: t.id, d },
        );
    else if (/^\d{1,6}$/.test(s))
        c = ctx.db.get<CycleRow>("SELECT * FROM cycles WHERE team_id = $t AND number = $n", {
            t: t.id,
            n: Number(s),
        });
    if (c === undefined) throw badRequest(`${t.key} has no cycle ${String(value)}`);
    if (c.completed_at !== null) throw conflict(`cycle ${c.number} is over`);
    return c;
}

export function listCycles(ctx: Ctx, v: Viewer, p: P) {
    const t = visibleTeam(ctx, v, p.team);
    const d = today(ctx);
    const rows = ctx.db.all<
        CycleRow & { issues: number; done: number; points: number; done_points: number }
    >(
        `SELECT c.*,
            COUNT(i.id) AS issues,
            COALESCE(SUM(s.type = 'done'), 0) AS done,
            COALESCE(SUM(i.estimate), 0) AS points,
            COALESCE(SUM(CASE WHEN s.type = 'done' THEN i.estimate END), 0) AS done_points
         FROM cycles c LEFT JOIN issues i ON i.cycle_id = c.id LEFT JOIN states s ON s.id = i.state_id
         WHERE c.team_id = $t GROUP BY c.id ORDER BY c.number DESC LIMIT 20`,
        { t: t.id },
    );
    return {
        team: t.key,
        cycles: rows.map((c) => ({
            number: c.number,
            startsOn: c.starts_on,
            endsOn: c.ends_on,
            status:
                c.completed_at !== null || c.ends_on <= d
                    ? "completed"
                    : c.starts_on <= d
                      ? "current"
                      : "upcoming",
            issues: c.issues,
            done: c.done,
            points: c.points,
            donePoints: c.done_points,
        })),
    };
}
