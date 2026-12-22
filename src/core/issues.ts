import { ApiError, badRequest, conflict, forbidden, notFound } from "../errors.ts";
import { PRIORITIES } from "../operations.ts";
import {
    activity,
    audit,
    CLOSED_TYPES,
    type Ctx,
    date,
    firstState,
    ISSUE_KEY,
    type IssueRow,
    isAdmin,
    isNone,
    iso,
    issueKey,
    line,
    type P,
    requireScope,
    type StateRow,
    stateByName,
    type TeamRow,
    text,
    touchClaim,
    type UserRow,
    userByHandle,
    type Viewer,
    visibleIssue,
    visibleTeam,
    visibleTeamIds,
} from "./context.ts";
import { type CycleRow, cycleFor, setState, templateFields } from "./teams.ts";

const HOUR = 3_600_000;

const SELECT = `
SELECT i.*, t.key AS team_key, t.claim_hours AS team_claim_hours, s.name AS state_name, s.type AS state_type,
    a.handle AS assignee_handle, c.handle AS creator_handle, cl.handle AS claimer_handle,
    pr.name AS project_name, m.name AS milestone_name, cy.number AS cycle_number,
    pt.key || '-' || par.number AS parent_key, par.team_id AS parent_team,
    (SELECT json_group_array(l.name) FROM issue_labels il JOIN labels l ON l.id = il.label_id
        WHERE il.issue_id = i.id) AS label_names
FROM issues i
JOIN teams t ON t.id = i.team_id
JOIN states s ON s.id = i.state_id
LEFT JOIN users a ON a.id = i.assignee_id
LEFT JOIN users c ON c.id = i.creator_id
LEFT JOIN users cl ON cl.id = i.claimed_by
LEFT JOIN projects pr ON pr.id = i.project_id
LEFT JOIN milestones m ON m.id = i.milestone_id
LEFT JOIN cycles cy ON cy.id = i.cycle_id
LEFT JOIN issues par ON par.id = i.parent_id
LEFT JOIN teams pt ON pt.id = par.team_id`;

interface Joined extends IssueRow {
    team_key: string;
    team_claim_hours: number;
    state_name: string;
    state_type: StateRow["type"];
    assignee_handle: string | null;
    creator_handle: string | null;
    claimer_handle: string | null;
    project_name: string | null;
    milestone_name: string | null;
    cycle_number: number | null;
    parent_key: string | null;
    parent_team: number | null;
    label_names: string;
}

export type IssueJson = ReturnType<typeof issueJson>;

function issueJson(ctx: Ctx, r: Joined, visible: number[], slug: string) {
    const key = `${r.team_key}-${r.number}`;
    return {
        key,
        team: r.team_key,
        number: r.number,
        title: r.title,
        description: r.description,
        state: { name: r.state_name, type: r.state_type },
        priority: PRIORITIES[r.priority] as string,
        estimate: r.estimate,
        assignee: r.assignee_handle,
        creator: r.creator_handle ?? r.external_creator,
        labels: (JSON.parse(r.label_names) as string[]).sort((a, b) => a.localeCompare(b)),
        dueDate: r.due_date,
        parent: r.parent_team !== null && visible.includes(r.parent_team) ? r.parent_key : null,
        project: r.project_id === null ? null : { id: r.project_id, name: r.project_name },
        milestone: r.milestone_name,
        cycle: r.cycle_number,
        agentReady: r.agent_ready === 1,
        acceptance: r.acceptance,
        claimedBy: r.claimer_handle,
        claimedAt: iso(r.claimed_at),
        claimExpiresAt:
            r.claimed_by === null || r.team_claim_hours === 0
                ? null
                : iso(
                      (r.claim_touched_at ?? r.claimed_at ?? r.updated_at) +
                          r.team_claim_hours * HOUR,
                  ),
        staleClaim: r.stale_claim,
        branch: r.branch,
        prUrl: r.pr_url,
        url: `${ctx.baseUrl}/${slug}/issue/${key}`,
        createdAt: iso(r.created_at) as string,
        updatedAt: iso(r.updated_at) as string,
        startedAt: iso(r.started_at),
        completedAt: iso(r.completed_at),
        canceledAt: iso(r.canceled_at),
    };
}

function load(ctx: Ctx, v: Viewer, id: number) {
    const r = ctx.db.get<Joined>(`${SELECT} WHERE i.id = $id`, { id }) as Joined;
    return issueJson(ctx, r, visibleTeamIds(ctx, v), v.workspace.slug);
}

// --- full-text search -----------------------------------------------------------------------

/** People's words as an FTS5 query that can't be a syntax error: each word quoted, as a prefix. */
export function ftsQuery(q: string): string | null {
    const words = q.match(/[\p{L}\p{N}_]+/gu)?.slice(0, 12) ?? [];
    if (words.length === 0) return null;
    return words.map((w) => `"${w}"*`).join(" ");
}

// --- listing --------------------------------------------------------------------------------

export function listIssues(ctx: Ctx, v: Viewer, p: P) {
    const visible = visibleTeamIds(ctx, v);
    const where = ["i.workspace_id = $w", "i.team_id IN (SELECT value FROM json_each($teams))"];
    const params: Record<string, string | number | null> = {
        w: v.workspace.id,
        teams: JSON.stringify(visible),
    };
    let team: TeamRow | null = null;
    if (p.team !== undefined) {
        team = visibleTeam(ctx, v, p.team);
        where.push("i.team_id = $team");
        params.team = team.id;
    }
    if (p.state !== undefined) {
        where.push("s.name = $state");
        params.state = String(p.state);
    }
    if (p.stateType !== undefined) {
        where.push("s.type IN (SELECT value FROM json_each($types))");
        params.types = JSON.stringify(p.stateType);
    }
    if (p.open !== undefined)
        where.push(`s.type ${p.open === true ? "NOT IN" : "IN"} ('done', 'canceled')`);
    if (p.assignee !== undefined) {
        const a = String(p.assignee);
        if (a === "none") where.push("i.assignee_id IS NULL");
        else {
            where.push("i.assignee_id = $assignee");
            params.assignee = a === "me" ? (v.user?.id ?? 0) : userByHandle(ctx, v, a).id;
        }
    }
    if (p.label !== undefined) {
        where.push(
            "EXISTS (SELECT 1 FROM issue_labels il JOIN labels l ON l.id = il.label_id WHERE il.issue_id = i.id AND l.name = $label)",
        );
        params.label = String(p.label);
    }
    if (p.priority !== undefined) {
        where.push("i.priority = $priority");
        params.priority = PRIORITIES.indexOf(p.priority as (typeof PRIORITIES)[number]);
    }
    if (p.project !== undefined) {
        where.push("i.project_id = $project");
        params.project = p.project as number;
    }
    if (p.cycle !== undefined) {
        if (team === null) throw badRequest("filtering by cycle needs a team");
        where.push("i.cycle_id = $cycle");
        params.cycle = cycleNamed(ctx, team, p.cycle)?.id ?? 0;
    }
    if (p.parent !== undefined) {
        where.push("i.parent_id = $parent");
        params.parent = visibleIssue(ctx, v, p.parent).id;
    }
    if (p.agentReady !== undefined) where.push(`i.agent_ready = ${p.agentReady === true ? 1 : 0}`);
    if (p.claimed !== undefined)
        where.push(`i.claimed_by IS ${p.claimed === true ? "NOT NULL" : "NULL"}`);
    if (p.q !== undefined) {
        const match = ftsQuery(String(p.q));
        where.push(
            match === null
                ? "0"
                : "i.id IN (SELECT rowid FROM issues_fts WHERE issues_fts MATCH $match)",
        );
        if (match !== null) params.match = match;
    }
    const order =
        {
            priority:
                "CASE WHEN i.priority = 0 THEN 5 ELSE i.priority END, i.updated_at DESC, i.id DESC",
            updated: "i.updated_at DESC, i.id DESC",
            created: "i.created_at DESC, i.id DESC",
            due: "i.due_date IS NULL, i.due_date, i.id",
        }[String(p.sort ?? "priority")] ?? "i.id";
    const limit = (p.limit as number | undefined) ?? 100;
    params.limit = limit + 1;
    params.offset = (p.offset as number | undefined) ?? 0;
    const rows = ctx.db.all<Joined>(
        `${SELECT} WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT $limit OFFSET $offset`,
        params,
    );
    return {
        issues: rows.slice(0, limit).map((r) => issueJson(ctx, r, visible, v.workspace.slug)),
        hasMore: rows.length > limit,
    };
}

/** A cycle by "current", "next" or number, finished ones included (for filters). */
function cycleNamed(ctx: Ctx, t: TeamRow, value: unknown): CycleRow | null {
    const s = String(value).trim().toLowerCase();
    if (/^\d{1,6}$/.test(s))
        return (
            ctx.db.get<CycleRow>("SELECT * FROM cycles WHERE team_id = $t AND number = $n", {
                t: t.id,
                n: Number(s),
            }) ?? null
        );
    try {
        return cycleFor(ctx, t, s);
    } catch {
        return null;
    }
}

export function searchIssues(ctx: Ctx, v: Viewer, p: P) {
    const q = String(p.q).trim();
    const limit = (p.limit as number | undefined) ?? 20;
    const results: { issue: IssueJson; snippet: string }[] = [];
    if (ISSUE_KEY.test(q)) {
        try {
            results.push({ issue: load(ctx, v, visibleIssue(ctx, v, q).id), snippet: "" });
        } catch (err) {
            if (!(err instanceof ApiError)) throw err;
        }
    }
    const match = ftsQuery(q);
    if (match !== null) {
        const rows = ctx.db.all<{ id: number; snip: string }>(
            `SELECT i.id, snippet(issues_fts, -1, '\uE000', '\uE001', '…', 16) AS snip
             FROM issues_fts JOIN issues i ON i.id = issues_fts.rowid
             WHERE issues_fts MATCH $match AND i.workspace_id = $w
               AND i.team_id IN (SELECT value FROM json_each($teams))
             ORDER BY bm25(issues_fts, 10.0, 2.0, 1.0) LIMIT $limit`,
            { match, w: v.workspace.id, teams: JSON.stringify(visibleTeamIds(ctx, v)), limit },
        );
        for (const r of rows) {
            if (results.some((x) => x.issue.key === load(ctx, v, r.id).key)) continue;
            results.push({
                issue: load(ctx, v, r.id),
                snippet: r.snip.replace(/[\uE000\uE001]/g, "**").replace(/\s+/g, " "),
            });
        }
    }
    return { results: results.slice(0, limit) };
}

// --- creating and changing ------------------------------------------------------------------

/** Whether someone may work on a team's issues: any team, or a private one they are in. */
function canWorkIn(ctx: Ctx, team: TeamRow, userId: number): boolean {
    return (
        team.private === 0 ||
        ctx.db.get(
            `SELECT 1 FROM users WHERE id = $u AND (role = 'admin'
                OR id IN (SELECT user_id FROM team_members WHERE team_id = $t))`,
            { t: team.id, u: userId },
        ) !== undefined
    );
}

/** A member who may work on the team's issues: not disabled, and in the team if it is private. */
function assignable(ctx: Ctx, v: Viewer, team: TeamRow, value: unknown): UserRow {
    const u = value === "me" ? v.user : userByHandle(ctx, v, value);
    if (u === null)
        throw badRequest('the operator can\'t be assigned; name a member instead of "me"');
    if (u.disabled_at !== null) throw conflict(`${u.handle} is disabled`);
    if (!canWorkIn(ctx, team, u.id))
        throw badRequest(`${u.handle} is not in the private team ${team.key}`);
    return u;
}

const BRANCH = /^[\w./-]{1,250}$/;

/**
 * Applies the fields of a create or update call to an issue, recording each change in its
 * history. The caller has already checked the scope.
 */
function applyFields(ctx: Ctx, v: Viewer, issue: IssueRow, team: TeamRow, p: P, isNew: boolean) {
    const set: Record<string, string | number | null> = {};
    const log = (kind: string, from: unknown, to: unknown) => {
        if (!isNew && from !== to) activity(ctx, v, issue.id, kind, { from, to });
    };
    if (p.title !== undefined && !isNew) {
        set.title = line(p.title, "title", 1, 300);
        log("title", issue.title, set.title);
    }
    if (p.description !== undefined) {
        set.description = text(p.description, "description", 50_000);
        if (!isNew && set.description !== issue.description)
            activity(ctx, v, issue.id, "description");
    }
    if (p.priority !== undefined) {
        set.priority = PRIORITIES.indexOf(p.priority as (typeof PRIORITIES)[number]);
        log("priority", PRIORITIES[issue.priority], p.priority);
    }
    if (p.estimate !== undefined) {
        set.estimate = p.estimate as number;
        log("estimate", issue.estimate, set.estimate);
    }
    if (p.assignee !== undefined) {
        const before = issue.assignee_id;
        set.assignee_id = isNone(p.assignee) ? null : assignable(ctx, v, team, p.assignee).id;
        if (before !== set.assignee_id)
            log("assignee", handleOf(ctx, before), handleOf(ctx, set.assignee_id));
    }
    if (p.dueDate !== undefined) {
        set.due_date = isNone(p.dueDate) ? null : date(p.dueDate, "dueDate");
        log("dueDate", issue.due_date, set.due_date);
    }
    if (p.parent !== undefined) {
        let parent: IssueRow | null = null;
        if (!isNone(p.parent)) {
            parent = visibleIssue(ctx, v, p.parent);
            for (let up: IssueRow | null = parent; up !== null; ) {
                if (up.id === issue.id) throw badRequest("an issue can't be its own ancestor");
                up =
                    up.parent_id === null
                        ? null
                        : (ctx.db.get<IssueRow>("SELECT * FROM issues WHERE id = $id", {
                              id: up.parent_id,
                          }) ?? null);
            }
        }
        set.parent_id = parent?.id ?? null;
        if (issue.parent_id !== set.parent_id)
            log("parent", null, parent ? `${p.parent}`.toUpperCase() : null);
    }
    let projectId = issue.project_id;
    if (p.project !== undefined) {
        projectId = p.project === 0 ? null : (p.project as number);
        if (
            projectId !== null &&
            ctx.db.get("SELECT 1 FROM projects WHERE id = $id AND workspace_id = $w", {
                id: projectId,
                w: v.workspace.id,
            }) === undefined
        )
            throw badRequest(`no project ${projectId}`);
        set.project_id = projectId;
        if (projectId !== issue.project_id) {
            log(
                "project",
                nameOf(ctx, "projects", issue.project_id),
                nameOf(ctx, "projects", projectId),
            );
            if (p.milestone === undefined) set.milestone_id = null;
        }
    }
    if (p.milestone !== undefined) {
        if (isNone(p.milestone)) set.milestone_id = null;
        else {
            if (projectId === null) throw badRequest("set a project before a milestone");
            const m = ctx.db.get<{ id: number }>(
                "SELECT id FROM milestones WHERE project_id = $p AND name = $n",
                { p: projectId, n: String(p.milestone) },
            );
            if (m === undefined)
                throw badRequest(`the project has no milestone ${String(p.milestone)}`);
            set.milestone_id = m.id;
        }
        log(
            "milestone",
            nameOf(ctx, "milestones", issue.milestone_id),
            nameOf(ctx, "milestones", set.milestone_id),
        );
    }
    if (p.cycle !== undefined) {
        if (isNone(p.cycle)) set.cycle_id = null;
        else {
            if (team.cycle_weeks === null) throw badRequest(`${team.key} does not use cycles`);
            set.cycle_id = cycleFor(ctx, team, p.cycle).id;
        }
        log("cycle", cycleNumber(ctx, issue.cycle_id), cycleNumber(ctx, set.cycle_id));
    }
    if (p.acceptance !== undefined) {
        set.acceptance = text(p.acceptance, "acceptance", 20_000);
        if (!isNew && set.acceptance !== issue.acceptance) activity(ctx, v, issue.id, "acceptance");
    }
    if (p.agentReady !== undefined) {
        set.agent_ready = p.agentReady === true ? 1 : 0;
        log("agentReady", issue.agent_ready === 1, p.agentReady === true);
    }
    const acceptance = (set.acceptance as string | undefined) ?? issue.acceptance;
    if (((set.agent_ready as number | undefined) ?? issue.agent_ready) === 1 && acceptance === "")
        throw badRequest("an agent-ready issue needs acceptance criteria");
    if (p.branch !== undefined) {
        if (isNone(p.branch)) set.branch = null;
        else {
            const b = String(p.branch).trim();
            if (!BRANCH.test(b)) throw badRequest("branch must be a git branch name");
            set.branch = b;
        }
        log("branch", issue.branch, set.branch);
    }
    if (p.prUrl !== undefined) {
        if (isNone(p.prUrl)) set.pr_url = null;
        else {
            let url: URL;
            try {
                url = new URL(String(p.prUrl).trim());
            } catch {
                throw badRequest("prUrl must be an https address");
            }
            if (url.protocol !== "https:" && url.protocol !== "http:")
                throw badRequest("prUrl must be an https address");
            set.pr_url = url.href;
        }
        log("prUrl", issue.pr_url, set.pr_url);
    }
    const columns = Object.keys(set);
    if (columns.length > 0) {
        ctx.db.run(
            `UPDATE issues SET ${columns.map((c) => `${c} = $${c}`).join(", ")}, updated_at = $now WHERE id = $id`,
            { ...set, id: issue.id, now: ctx.now() },
        );
    }
    if (p.labels !== undefined) setLabels(ctx, v, issue, p.labels as string[], isNew);
    if (p.state !== undefined)
        setState(ctx, isNew ? null : v, issue.id, stateByName(ctx, team.id, p.state), null);
}

function handleOf(ctx: Ctx, id: number | null | undefined): string | null {
    if (id === null || id === undefined) return null;
    return (
        ctx.db.get<{ handle: string }>("SELECT handle FROM users WHERE id = $id", { id })?.handle ??
        null
    );
}

function nameOf(ctx: Ctx, table: "projects" | "milestones", id: unknown): string | null {
    if (id === null || id === undefined) return null;
    return (
        ctx.db.get<{ name: string }>(`SELECT name FROM ${table} WHERE id = $id`, {
            id: id as number,
        })?.name ?? null
    );
}

function cycleNumber(ctx: Ctx, id: unknown): number | null {
    if (id === null || id === undefined) return null;
    return (
        ctx.db.get<{ number: number }>("SELECT number FROM cycles WHERE id = $id", {
            id: id as number,
        })?.number ?? null
    );
}

function setLabels(ctx: Ctx, v: Viewer, issue: IssueRow, names: string[], isNew: boolean): void {
    const ids = names.map((n) => {
        const l = ctx.db.get<{ id: number; name: string }>(
            "SELECT id, name FROM labels WHERE workspace_id = $w AND name = $n",
            { w: v.workspace.id, n: n.trim() },
        );
        if (l === undefined) throw badRequest(`no label called ${n}; create it first`);
        return l;
    });
    const before = ctx.db
        .all<{ name: string }>(
            "SELECT l.name FROM issue_labels il JOIN labels l ON l.id = il.label_id WHERE il.issue_id = $i ORDER BY l.name",
            { i: issue.id },
        )
        .map((r) => r.name);
    ctx.db.run("DELETE FROM issue_labels WHERE issue_id = $i", { i: issue.id });
    for (const l of ids)
        ctx.db.run("INSERT OR IGNORE INTO issue_labels (issue_id, label_id) VALUES ($i, $l)", {
            i: issue.id,
            l: l.id,
        });
    const after = [...new Set(ids.map((l) => l.name))].sort();
    if (!isNew && before.join(",") !== after.join(","))
        activity(ctx, v, issue.id, "labels", { from: before, to: after });
}

export function getRow(ctx: Ctx, id: number): IssueRow {
    return ctx.db.get<IssueRow>("SELECT * FROM issues WHERE id = $id", { id }) as IssueRow;
}

/** Inserts an issue with the next number of its team, in the team's default state. */
export function insertIssue(
    ctx: Ctx,
    team: TeamRow,
    title: string,
    creatorId: number | null,
    at: number = ctx.now(),
): IssueRow {
    const number = (
        ctx.db.get<{ n: number }>("SELECT next_number AS n FROM teams WHERE id = $t", {
            t: team.id,
        }) as { n: number }
    ).n;
    ctx.db.run("UPDATE teams SET next_number = next_number + 1 WHERE id = $t", { t: team.id });
    const state = firstState(ctx, team.id, "unstarted") ?? firstState(ctx, team.id, "backlog");
    if (state === null) throw conflict(`${team.key} has no state for new issues`);
    const { id } = ctx.db.run(
        `INSERT INTO issues (workspace_id, team_id, number, title, state_id, creator_id, created_at, updated_at)
         VALUES ($w, $t, $n, $title, $s, $c, $at, $at)`,
        { w: team.workspace_id, t: team.id, n: number, title, s: state.id, c: creatorId, at },
    );
    return getRow(ctx, id);
}

export function createIssue(ctx: Ctx, v: Viewer, p: P) {
    const team = visibleTeam(ctx, v, p.team);
    const template = p.template === undefined ? null : templateFields(ctx, team, p.template);
    const issue = insertIssue(ctx, team, line(p.title, "title", 1, 300), v.user?.id ?? null);
    // What the call sets wins over the template.
    applyFields(ctx, v, issue, team, { ...template, ...p }, true);
    activity(ctx, v, issue.id, "created", template ? { template: template.name } : {});
    return { issue: load(ctx, v, issue.id) };
}

const CLAIM_FIELDS = new Set(["workspace", "issue", "state", "branch", "prUrl"]);

/** Write access, or the claim scope on an issue the caller claimed (for the fields it lists). */
function requireWork(v: Viewer, issue: IssueRow, fields: string[]): void {
    if (v.operator || v.scopes.has("write")) return;
    if (issue.claimed_by !== null && issue.claimed_by === v.user?.id) {
        const extra = fields.filter((f) => !CLAIM_FIELDS.has(f));
        if (extra.length === 0) return;
        throw forbidden(
            `with the claim scope only, you can change state, branch and prUrl (not ${extra.join(", ")})`,
        );
    }
    throw forbidden(
        v.via === "token"
            ? "this token needs the write scope, or to have claimed the issue"
            : "your role does not allow changing issues",
    );
}

export function updateIssue(ctx: Ctx, v: Viewer, p: P) {
    const issue = visibleIssue(ctx, v, p.issue);
    requireWork(v, issue, Object.keys(p));
    const team = ctx.db.get<TeamRow>("SELECT * FROM teams WHERE id = $t", {
        t: issue.team_id,
    }) as TeamRow;
    applyFields(ctx, v, issue, team, p, false);
    if (v.user) touchClaim(ctx, issue.id, v.user.id);
    return { issue: load(ctx, v, issue.id) };
}

export function deleteIssue(ctx: Ctx, v: Viewer, p: P) {
    const issue = visibleIssue(ctx, v, p.issue);
    const key = String(p.issue).toUpperCase();
    ctx.db.run("DELETE FROM issues WHERE id = $id", { id: issue.id });
    audit(ctx, v, v.workspace.id, "issue.delete", key, { title: issue.title });
    return { removed: 1 };
}

/**
 * Moves an issue to another team: it gets that team's next key, and its old key keeps finding
 * it. Its state becomes the new team's state of the same name, or of the same type. It leaves
 * its cycle, and its assignee if they can't work in the new team.
 */
export function moveIssue(ctx: Ctx, v: Viewer, p: P) {
    const issue = visibleIssue(ctx, v, p.issue);
    const target = visibleTeam(ctx, v, p.team);
    const from = issueKey(ctx, issue);
    if (target.id === issue.team_id) throw badRequest(`${from} is already in ${target.key}`);
    if (issue.claimed_by !== null)
        throw conflict(
            `${from} is claimed by @${handleOf(ctx, issue.claimed_by)}; release the claim first`,
        );
    const state = ctx.db.get<StateRow>("SELECT * FROM states WHERE id = $id", {
        id: issue.state_id,
    }) as StateRow;
    const to =
        p.state !== undefined
            ? stateByName(ctx, target.id, p.state)
            : (ctx.db.get<StateRow>("SELECT * FROM states WHERE team_id = $t AND name = $n", {
                  t: target.id,
                  n: state.name,
              }) ??
              firstState(ctx, target.id, state.type) ??
              firstState(ctx, target.id, "unstarted") ??
              (firstState(ctx, target.id, "backlog") as StateRow));
    const number = (
        ctx.db.get<{ n: number }>("SELECT next_number AS n FROM teams WHERE id = $t", {
            t: target.id,
        }) as { n: number }
    ).n;
    ctx.db.run("UPDATE teams SET next_number = next_number + 1 WHERE id = $t", { t: target.id });
    ctx.db.run("INSERT INTO issue_aliases (team_id, number, issue_id) VALUES ($t, $n, $i)", {
        t: issue.team_id,
        n: issue.number,
        i: issue.id,
    });
    const keepState = to.type === state.type && to.name.toLowerCase() === state.name.toLowerCase();
    ctx.db.run(
        `UPDATE issues SET team_id = $t, number = $n, cycle_id = NULL, updated_at = $now
            ${keepState ? ", state_id = $s" : ""} WHERE id = $id`,
        {
            t: target.id,
            n: number,
            now: ctx.now(),
            id: issue.id,
            ...(keepState ? { s: to.id } : {}),
        },
    );
    const key = `${target.key}-${number}`;
    activity(ctx, v, issue.id, "moved", { from, to: key });
    if (!keepState) setState(ctx, v, issue.id, to, null);
    if (issue.cycle_id !== null)
        activity(ctx, v, issue.id, "cycle", { from: cycleNumber(ctx, issue.cycle_id), to: null });
    if (issue.assignee_id !== null && !canWorkIn(ctx, target, issue.assignee_id)) {
        ctx.db.run("UPDATE issues SET assignee_id = NULL WHERE id = $id", { id: issue.id });
        activity(ctx, v, issue.id, "assignee", {
            from: handleOf(ctx, issue.assignee_id),
            to: null,
        });
    }
    audit(ctx, v, v.workspace.id, "issue.move", from, { to: key });
    return { issue: load(ctx, v, issue.id) };
}

function comment(ctx: Ctx, v: Viewer, issueId: number, body: string): number {
    const { id } = ctx.db.run(
        "INSERT INTO comments (issue_id, author_id, body, created_at) VALUES ($i, $a, $b, $now)",
        { i: issueId, a: v.user?.id ?? null, b: body, now: ctx.now() },
    );
    ctx.db.run("UPDATE issues SET updated_at = $now WHERE id = $i", { i: issueId, now: ctx.now() });
    if (v.user) touchClaim(ctx, issueId, v.user.id);
    return id;
}

export function closeIssue(ctx: Ctx, v: Viewer, p: P) {
    const issue = visibleIssue(ctx, v, p.issue);
    requireWork(v, issue, ["state"]);
    const reason = p.reason === "canceled" ? "canceled" : "done";
    const target = firstState(ctx, issue.team_id, reason);
    if (target === null) throw conflict(`the team has no ${reason} state`);
    if (p.comment !== undefined) {
        requireScope(v, "comment");
        comment(ctx, v, issue.id, text(p.comment, "comment", 20_000, 1));
    }
    setState(ctx, v, issue.id, target, null);
    return { issue: load(ctx, v, issue.id) };
}

// --- claims ---------------------------------------------------------------------------------

/** Open issues that block this one, as keys the viewer may see (others as "a hidden issue"). */
function openBlockers(ctx: Ctx, v: Viewer, issueId: number): string[] {
    const visible = visibleTeamIds(ctx, v);
    return ctx.db
        .all<{ team_id: number; key: string }>(
            `SELECT b.team_id, t.key || '-' || b.number AS key FROM relations r
             JOIN issues b ON b.id = r.issue_id JOIN teams t ON t.id = b.team_id
             JOIN states s ON s.id = b.state_id
             WHERE r.other_id = $i AND r.type = 'blocks' AND s.type NOT IN ('done', 'canceled')`,
            { i: issueId },
        )
        .map((r) => (visible.includes(r.team_id) ? r.key : "a hidden issue"));
}

/**
 * Claims an agent-ready issue for the caller: assigns it to them and moves it to the team's
 * first started state. It runs inside one IMMEDIATE transaction and the update only matches an
 * unclaimed issue, so of any number of callers at once exactly one wins; the rest get 409.
 */
export function claimIssue(ctx: Ctx, v: Viewer, p: P) {
    const u = v.user;
    if (u === null) throw badRequest("the operator can't claim issues; use an agent's token");
    const issue = visibleIssue(ctx, v, p.issue);
    const key = String(p.issue).toUpperCase();
    // Claiming again renews the claim's lease.
    if (issue.claimed_by === u.id) {
        touchClaim(ctx, issue.id, u.id);
        return { issue: load(ctx, v, issue.id) };
    }
    if (issue.claimed_by !== null)
        throw conflict(`${key} is already claimed by ${handleOf(ctx, issue.claimed_by)}`);
    if (issue.agent_ready !== 1) throw conflict(`${key} is not marked agent-ready`);
    const state = ctx.db.get<StateRow>("SELECT * FROM states WHERE id = $s", {
        s: issue.state_id,
    }) as StateRow;
    if (CLOSED_TYPES.has(state.type)) throw conflict(`${key} is closed`);
    const blockers = openBlockers(ctx, v, issue.id);
    if (blockers.length > 0) throw conflict(`${key} is blocked by ${blockers.join(", ")}`);
    const now = ctx.now();
    const won = ctx.db.run(
        `UPDATE issues SET claimed_by = $u, claimed_at = $now, claim_touched_at = $now, stale_claim = NULL,
            assignee_id = $u, updated_at = $now
         WHERE id = $id AND claimed_by IS NULL AND agent_ready = 1`,
        { id: issue.id, u: u.id, now },
    );
    if (won.changes !== 1) throw conflict(`${key} was claimed by someone else first`);
    activity(ctx, v, issue.id, "claimed");
    if (state.type === "backlog" || state.type === "unstarted") {
        const started = firstState(ctx, issue.team_id, "started");
        if (started) setState(ctx, v, issue.id, started, null);
    }
    return { issue: load(ctx, v, issue.id) };
}

export function releaseIssue(ctx: Ctx, v: Viewer, p: P) {
    const issue = visibleIssue(ctx, v, p.issue);
    const key = String(p.issue).toUpperCase();
    if (issue.claimed_by === null) throw conflict(`${key} is not claimed`);
    if (issue.claimed_by !== v.user?.id && !isAdmin(v))
        throw forbidden("only whoever claimed it, or an admin, can release it");
    if (p.comment !== undefined) {
        requireScope(v, "comment");
        comment(ctx, v, issue.id, text(p.comment, "comment", 20_000, 1));
    }
    ctx.db.run(
        `UPDATE issues SET claimed_by = NULL, claimed_at = NULL, claim_touched_at = NULL, updated_at = $now,
            assignee_id = CASE WHEN assignee_id = claimed_by THEN NULL ELSE assignee_id END
         WHERE id = $id`,
        { id: issue.id, now: ctx.now() },
    );
    activity(ctx, v, issue.id, "released", { from: handleOf(ctx, issue.claimed_by) });
    const state = ctx.db.get<StateRow>("SELECT * FROM states WHERE id = $s", {
        s: issue.state_id,
    }) as StateRow;
    if (state.type === "started") {
        const back =
            firstState(ctx, issue.team_id, "unstarted") ??
            firstState(ctx, issue.team_id, "backlog");
        if (back) setState(ctx, v, issue.id, back, null);
    }
    return { issue: load(ctx, v, issue.id) };
}

/**
 * Releases claims whose agent has done nothing to the issue (no change, comment or renewed
 * claim) for the team's claim time, so a crashed or stuck agent can't hold work forever. The
 * issue goes back to not started and is marked as having a stale claim until it is claimed again.
 */
export function expireClaims(ctx: Ctx): void {
    const now = ctx.now();
    const stale = ctx.db.all<{
        id: number;
        claimed_by: number;
        handle: string;
        team_id: number;
        type: string;
    }>(
        `SELECT i.id, i.claimed_by, u.handle, i.team_id, s.type FROM issues i
         JOIN teams t ON t.id = i.team_id JOIN users u ON u.id = i.claimed_by JOIN states s ON s.id = i.state_id
         WHERE t.claim_hours > 0
           AND COALESCE(i.claim_touched_at, i.claimed_at) + t.claim_hours * ${HOUR} <= $now`,
        { now },
    );
    for (const r of stale) {
        ctx.db.run(
            `UPDATE issues SET claimed_by = NULL, claimed_at = NULL, claim_touched_at = NULL, stale_claim = $h,
                assignee_id = CASE WHEN assignee_id = claimed_by THEN NULL ELSE assignee_id END, updated_at = $now
             WHERE id = $id AND claimed_by = $u`,
            { id: r.id, u: r.claimed_by, h: r.handle, now },
        );
        activity(ctx, null, r.id, "released", { from: r.handle, stale: true }, "lease");
        if (r.type === "started") {
            const back =
                firstState(ctx, r.team_id, "unstarted") ?? firstState(ctx, r.team_id, "backlog");
            if (back) setState(ctx, null, r.id, back, "lease");
        }
    }
}

// --- relations and comments -----------------------------------------------------------------

export function addRelation(ctx: Ctx, v: Viewer, p: P) {
    const issue = visibleIssue(ctx, v, p.issue);
    const other = visibleIssue(ctx, v, p.other);
    if (issue.id === other.id) throw badRequest("an issue can't relate to itself");
    const type = String(p.type);
    const [from, to, stored] =
        type === "blocked_by" ? [other, issue, "blocks"] : [issue, other, type];
    const exists = ctx.db.get(
        `SELECT 1 FROM relations WHERE type = $t AND ((issue_id = $a AND other_id = $b)
            OR ($t = 'related' AND issue_id = $b AND other_id = $a))`,
        { t: stored, a: from.id, b: to.id },
    );
    if (exists) throw conflict("these issues are already related that way");
    if (
        stored === "blocks" &&
        ctx.db.get(
            "SELECT 1 FROM relations WHERE type = 'blocks' AND issue_id = $b AND other_id = $a",
            {
                a: from.id,
                b: to.id,
            },
        )
    )
        throw conflict("two issues can't block each other");
    ctx.db.run(
        "INSERT INTO relations (issue_id, other_id, type, created_at) VALUES ($a, $b, $t, $now)",
        { a: from.id, b: to.id, t: stored, now: ctx.now() },
    );
    const otherKey = String(p.other).toUpperCase();
    activity(ctx, v, issue.id, "relation", { added: type, issue: otherKey });
    return { issue: load(ctx, v, issue.id) };
}

export function removeRelation(ctx: Ctx, v: Viewer, p: P) {
    const issue = visibleIssue(ctx, v, p.issue);
    const r = ctx.db.get<{ id: number; other_team: number }>(
        `SELECT r.id, o.team_id AS other_team FROM relations r
         JOIN issues o ON o.id = CASE WHEN r.issue_id = $i THEN r.other_id ELSE r.issue_id END
         WHERE r.id = $id AND (r.issue_id = $i OR r.other_id = $i)`,
        { id: p.relation as number, i: issue.id },
    );
    // A relation to an issue the caller can't see is as missing as one that doesn't exist.
    if (r === undefined || !visibleTeamIds(ctx, v).includes(r.other_team))
        throw notFound("no such relation on this issue");
    ctx.db.run("DELETE FROM relations WHERE id = $id", { id: r.id });
    activity(ctx, v, issue.id, "relation", { removed: p.relation });
    return { issue: load(ctx, v, issue.id) };
}

export function addComment(ctx: Ctx, v: Viewer, p: P) {
    const issue = visibleIssue(ctx, v, p.issue);
    const body = text(p.body, "body", 20_000, 1);
    const id = comment(ctx, v, issue.id, body);
    return {
        comment: { id, author: v.user?.handle ?? "operator", body, createdAt: iso(ctx.now()) },
    };
}

export function deleteComment(ctx: Ctx, v: Viewer, p: P) {
    const issue = visibleIssue(ctx, v, p.issue);
    const c = ctx.db.get<{ id: number; author_id: number | null }>(
        "SELECT id, author_id FROM comments WHERE id = $id AND issue_id = $i",
        { id: p.comment as number, i: issue.id },
    );
    if (c === undefined) throw notFound("no such comment");
    if (c.author_id !== v.user?.id && !isAdmin(v))
        throw forbidden("only its author or an admin can delete a comment");
    ctx.db.run("DELETE FROM comments WHERE id = $id", { id: c.id });
    return { removed: 1 };
}

// --- one issue, in full ---------------------------------------------------------------------

/**
 * History that names another issue (a relation, a parent) says "a hidden issue" when the viewer
 * can't see that issue's team, so a private team's keys never show on a public issue.
 */
function hideKeys(ctx: Ctx, v: Viewer, kind: string, detail: Record<string, unknown>) {
    if (kind === "moved") {
        // Both keys are the issue's own, but either may be in a team the viewer can't see.
        for (const f of ["from", "to"]) {
            try {
                visibleTeam(ctx, v, ISSUE_KEY.exec(String(detail[f]))?.[1]);
            } catch (err) {
                if (!(err instanceof ApiError)) throw err;
                detail[f] = "another team";
            }
        }
        return detail;
    }
    const fields = kind === "relation" ? ["issue"] : kind === "parent" ? ["from", "to"] : [];
    for (const f of fields) {
        const key = detail[f];
        if (typeof key !== "string") continue;
        try {
            visibleIssue(ctx, v, key);
        } catch (err) {
            if (!(err instanceof ApiError)) throw err;
            detail[f] = "a hidden issue";
        }
    }
    return detail;
}

export function getIssue(ctx: Ctx, v: Viewer, p: P) {
    const issue = visibleIssue(ctx, v, p.issue);
    const visible = JSON.stringify(visibleTeamIds(ctx, v));
    const subIssues = ctx.db
        .all<{ id: number }>(
            "SELECT id FROM issues WHERE parent_id = $i AND team_id IN (SELECT value FROM json_each($t)) ORDER BY number",
            { i: issue.id, t: visible },
        )
        .map((r) => load(ctx, v, r.id));
    const relations = ctx.db
        .all<{ id: number; type: string; issue_id: number; other_id: number }>(
            `SELECT r.id, r.type, r.issue_id, r.other_id FROM relations r
             JOIN issues o ON o.id = CASE WHEN r.issue_id = $i THEN r.other_id ELSE r.issue_id END
             WHERE (r.issue_id = $i OR r.other_id = $i) AND o.team_id IN (SELECT value FROM json_each($t))
             ORDER BY r.id`,
            { i: issue.id, t: visible },
        )
        .map((r) => {
            const outgoing = r.issue_id === issue.id;
            const type =
                r.type === "related"
                    ? "related"
                    : outgoing
                      ? r.type
                      : r.type === "blocks"
                        ? "blocked_by"
                        : "duplicated_by";
            const o = load(ctx, v, outgoing ? r.other_id : r.issue_id);
            return { id: r.id, type, issue: { key: o.key, title: o.title, state: o.state } };
        });
    const comments = ctx.db
        .all<{
            id: number;
            body: string;
            created_at: number;
            handle: string | null;
            kind: string | null;
            external_author: string | null;
        }>(
            `SELECT c.id, c.body, c.created_at, u.handle, u.kind, c.external_author FROM comments c
             LEFT JOIN users u ON u.id = c.author_id WHERE c.issue_id = $i ORDER BY c.created_at, c.id`,
            { i: issue.id },
        )
        .map((c) => ({
            id: c.id,
            author: c.handle ?? c.external_author ?? "someone",
            agent: c.kind === "agent",
            body: c.body,
            createdAt: iso(c.created_at),
        }));
    const history = ctx.db
        .all<{
            kind: string;
            detail: string;
            created_at: number;
            handle: string | null;
            actor_label: string | null;
        }>(
            `SELECT a.kind, a.detail, a.created_at, u.handle, a.actor_label FROM activity a
             LEFT JOIN users u ON u.id = a.actor_id WHERE a.issue_id = $i ORDER BY a.id DESC LIMIT 200`,
            { i: issue.id },
        )
        .reverse()
        .map((a) => ({
            actor: a.handle ?? a.actor_label ?? "someone",
            kind: a.kind,
            detail: hideKeys(ctx, v, a.kind, JSON.parse(a.detail) as Record<string, unknown>),
            at: iso(a.created_at),
        }));
    const links = ctx.db
        .all<{
            kind: string;
            ref: string;
            title: string;
            url: string;
            state: string;
            author: string | null;
            updated_at: number;
            full_name: string;
        }>(
            `SELECT l.*, r.full_name FROM github_links l JOIN github_repos r ON r.id = l.repo_id
             WHERE l.issue_id = $i ORDER BY l.updated_at DESC`,
            { i: issue.id },
        )
        .map((l) => ({
            kind: l.kind,
            repo: l.full_name,
            ref: l.ref,
            title: l.title,
            url: l.url,
            state: l.state,
            author: l.author,
            updatedAt: iso(l.updated_at),
        }));
    return { issue: load(ctx, v, issue.id), subIssues, relations, comments, history, links };
}

// --- the agent lane -------------------------------------------------------------------------

export function listAgentWork(ctx: Ctx, v: Viewer, p: P) {
    const team = p.team === undefined ? null : visibleTeam(ctx, v, p.team);
    const teams = team ? JSON.stringify([team.id]) : JSON.stringify(visibleTeamIds(ctx, v));
    const agents = ctx.db.all<UserRow>(
        "SELECT * FROM users WHERE workspace_id = $w AND kind = 'agent' AND disabled_at IS NULL ORDER BY handle",
        { w: v.workspace.id },
    );
    return {
        agents: agents.map((a) => {
            const rows = ctx.db.all<{ id: number; last: number | null }>(
                `SELECT i.id, MAX(COALESCE((SELECT MAX(created_at) FROM activity WHERE issue_id = i.id AND actor_id = $a), 0),
                        COALESCE((SELECT MAX(created_at) FROM comments WHERE issue_id = i.id AND author_id = $a), 0),
                        COALESCE(i.claimed_at, 0)) AS last
                 FROM issues i JOIN states s ON s.id = i.state_id
                 WHERE i.claimed_by = $a AND s.type NOT IN ('done', 'canceled')
                   AND i.team_id IN (SELECT value FROM json_each($t))
                 ORDER BY i.claimed_at`,
                { a: a.id, t: teams },
            );
            return {
                handle: a.handle,
                name: a.name,
                issues: rows.map((r) => {
                    const issue = load(ctx, v, r.id);
                    const pr = ctx.db.get<{ url: string; state: string }>(
                        "SELECT url, state FROM github_links WHERE issue_id = $i AND kind = 'pr' ORDER BY updated_at DESC LIMIT 1",
                        { i: r.id },
                    );
                    const branch = ctx.db.get<{ ref: string }>(
                        "SELECT ref FROM github_links WHERE issue_id = $i AND kind = 'branch' ORDER BY updated_at DESC LIMIT 1",
                        { i: r.id },
                    );
                    return {
                        key: issue.key,
                        title: issue.title,
                        state: issue.state,
                        claimedAt: issue.claimedAt,
                        claimExpiresAt: issue.claimExpiresAt,
                        lastUpdate: iso(r.last),
                        branch: issue.branch ?? branch?.ref ?? null,
                        pr: pr
                            ? { url: pr.url, state: pr.state }
                            : issue.prUrl
                              ? { url: issue.prUrl, state: "open" }
                              : null,
                    };
                }),
            };
        }),
    };
}
