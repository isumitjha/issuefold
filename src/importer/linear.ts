import {
    activity,
    type Ctx,
    type StateRow,
    type TeamRow,
    type WorkspaceRow,
} from "../core/context.ts";
import { insertProject } from "../core/projects.ts";
import { ensureLabel, insertTeam } from "../core/teams.ts";
import type { StateType } from "../operations.ts";
import {
    body,
    color,
    day,
    emptyReport,
    ImportError,
    insertImported,
    labelName,
    mapped,
    ms,
    nodes,
    obj,
    optionalMs,
    type Report,
    remember,
    str,
    title,
} from "./common.ts";

// Imports from Linear: teams with their workflow states, labels, projects with milestones,
// issues with their sub-issues, relations and comments. The input has the shape of Linear's
// GraphQL API answers; `fetchLinear` reads it from the API, or a file can hold it. People are
// matched to members here by email; nobody gets an account or a role from an import.

const SOURCE = "linear";

/** Linear's state types on ours: triage waits like backlog, completed is done. */
const STATE_TYPES: Record<string, StateType> = {
    triage: "backlog",
    backlog: "backlog",
    unstarted: "unstarted",
    started: "started",
    completed: "done",
    canceled: "canceled",
};

const PROJECT_STATES: Record<string, string> = {
    backlog: "planned",
    planned: "planned",
    started: "started",
    paused: "paused",
    completed: "completed",
    canceled: "canceled",
};

const RELATIONS: Record<string, "blocks" | "duplicates" | "related"> = {
    blocks: "blocks",
    duplicate: "duplicates",
    related: "related",
    similar: "related",
};

export type LinearExport = Record<string, unknown>;

export function importLinear(
    ctx: Ctx,
    ws: WorkspaceRow,
    raw: LinearExport,
    dryRun: boolean,
    opts: { privateIntoPublic?: boolean } = {},
): Report {
    const data = obj(obj(raw).data ?? raw);
    const report = emptyReport(SOURCE, dryRun);
    const teamsIn = nodes(data.teams);
    if (teamsIn.length === 0)
        throw new ImportError("the export has no teams (expected teams.nodes)");
    const now = ctx.now();

    // People: matched by email only.
    const people = new Map<string, { id: number | null; name: string }>();
    for (const u of nodes(data.users)) {
        const id = str(u.id);
        if (id === null) continue;
        const email = str(u.email)?.toLowerCase() ?? null;
        const local =
            email === null
                ? undefined
                : ctx.db.get<{ id: number }>(
                      "SELECT id FROM users WHERE workspace_id = $w AND email = $e",
                      {
                          w: ws.id,
                          e: email,
                      },
                  );
        people.set(id, {
            id: local?.id ?? null,
            name: str(u.displayName) ?? str(u.name) ?? email ?? "someone",
        });
    }
    const person = (ref: unknown): { id: number | null; name: string | null } => {
        const id = str(obj(ref).id);
        if (id === null) return { id: null, name: null };
        const p = people.get(id);
        if (p && p.id === null && !report.unmatchedPeople.includes(p.name))
            report.unmatchedPeople.push(p.name);
        return p ?? { id: null, name: null };
    };

    // Teams and their states.
    const teams = new Map<string, TeamRow>();
    const states = new Map<string, number>();
    for (const t of teamsIn) {
        const linearId = str(t.id);
        const key = (str(t.key) ?? "").toUpperCase();
        if (linearId === null || !/^[A-Z][A-Z0-9]{1,6}$/.test(key)) {
            report.warnings.push(`skipped a team with an unusable key: ${key || "(none)"}`);
            continue;
        }
        const linearStates = nodes(t.states).sort(
            (a, b) => Number(a.position ?? 0) - Number(b.position ?? 0),
        );
        let team = ctx.db.get<TeamRow>("SELECT * FROM teams WHERE workspace_id = $w AND key = $k", {
            w: ws.id,
            k: key,
        });
        if (team === undefined) {
            const wanted: [string, StateType][] = linearStates
                .map((s): [string, StateType] => [
                    labelName(s.name) || "State",
                    STATE_TYPES[String(s.type)] ?? "unstarted",
                ])
                .filter(
                    ([name], i, all) =>
                        all.findIndex(([n]) => n.toLowerCase() === name.toLowerCase()) === i,
                );
            for (const type of ["unstarted", "done"] as const)
                if (
                    !wanted.some(
                        ([, t2]) => t2 === type || (type === "unstarted" && t2 === "backlog"),
                    )
                )
                    wanted.push([type === "done" ? "Done" : "Todo", type]);
            team = insertTeam(
                ctx,
                ws.id,
                key,
                title(t.name).slice(0, 80),
                t.private === true,
                wanted,
            );
            report.teams.created.push(key);
            report.states += wanted.length;
        } else {
            if (t.private === true && team.private === 0) {
                // Merging would show a private team's issues to the whole workspace.
                const what = `Linear's team ${key} is private, but ${key} here is public: its issues would be visible to everyone in the workspace`;
                if (!opts.privateIntoPublic) {
                    const refusal = `${what}. Make ${key} private first (update-team --team ${key} --private true), or pass --merge-private-into-public to merge it anyway.`;
                    if (!dryRun) throw new ImportError(refusal);
                    report.refused.push(refusal);
                    continue;
                }
                report.warnings.push(`${what} (--merge-private-into-public was given).`);
            }
            report.teams.matched.push(key);
        }
        teams.set(linearId, team);
        remember(ctx, ws.id, SOURCE, "team", linearId, team.id);
        for (const s of linearStates) {
            const sid = str(s.id);
            if (sid === null) continue;
            const name = labelName(s.name) || "State";
            let local = ctx.db.get<StateRow>(
                "SELECT * FROM states WHERE team_id = $t AND name = $n",
                { t: team.id, n: name },
            );
            if (local === undefined) {
                const position = (
                    ctx.db.get<{ n: number }>(
                        "SELECT COALESCE(MAX(position), 0) + 1 AS n FROM states WHERE team_id = $t",
                        { t: team.id },
                    ) as { n: number }
                ).n;
                ctx.db.run(
                    "INSERT INTO states (team_id, name, type, position) VALUES ($t, $n, $type, $p)",
                    {
                        t: team.id,
                        n: name,
                        type: STATE_TYPES[String(s.type)] ?? "unstarted",
                        p: position,
                    },
                );
                local = ctx.db.get<StateRow>(
                    "SELECT * FROM states WHERE team_id = $t AND name = $n",
                    { t: team.id, n: name },
                ) as StateRow;
                report.states++;
            }
            states.set(sid, local.id);
        }
    }

    // Labels.
    const labels = new Map<string, number>();
    const labelRows = [...nodes(data.issueLabels), ...teamsIn.flatMap((t) => nodes(t.labels))];
    for (const l of labelRows) {
        const id = str(l.id);
        const name = labelName(l.name);
        if (id === null || name === "" || labels.has(id)) continue;
        const before = ctx.db.get("SELECT 1 FROM labels WHERE workspace_id = $w AND name = $n", {
            w: ws.id,
            n: name,
        });
        labels.set(id, ensureLabel(ctx, ws.id, name, color(l.color)));
        if (before === undefined) report.labels++;
    }

    // Projects and milestones.
    const projects = new Map<string, number>();
    const milestones = new Map<string, { id: number; project: number }>();
    for (const p of nodes(data.projects)) {
        const id = str(p.id);
        if (id === null) continue;
        const name = title(p.name).slice(0, 80);
        let local =
            mapped(ctx, ws.id, SOURCE, "project", id) ??
            ctx.db.get<{ id: number }>(
                "SELECT id FROM projects WHERE workspace_id = $w AND name = $n",
                { w: ws.id, n: name },
            )?.id ??
            null;
        if (local === null) {
            const state = String(p.state ?? obj(p.status).type ?? "planned");
            local = insertProject(ctx, ws.id, name, {
                description: body(p.description, 20_000),
                status: PROJECT_STATES[state] ?? "planned",
                lead_id: person(p.lead).id,
                target_date: day(p.targetDate),
            });
            report.projects++;
        }
        remember(ctx, ws.id, SOURCE, "project", id, local);
        projects.set(id, local);
        for (const m of nodes(p.projectMilestones)) {
            const mid = str(m.id);
            const mname = title(m.name).slice(0, 80);
            if (mid === null) continue;
            let mlocal = ctx.db.get<{ id: number }>(
                "SELECT id FROM milestones WHERE project_id = $p AND name = $n",
                { p: local, n: mname },
            )?.id;
            if (mlocal === undefined) {
                mlocal = ctx.db.run(
                    "INSERT INTO milestones (project_id, name, target_date, created_at) VALUES ($p, $n, $t, $now)",
                    {
                        p: local,
                        n: mname,
                        t: day(m.targetDate),
                        now,
                    },
                ).id;
                report.milestones++;
            }
            milestones.set(mid, { id: mlocal, project: local });
        }
    }

    // Issues, then what links them to each other.
    const issuesIn = nodes(data.issues);
    const issues = new Map<string, number>();
    for (const i of issuesIn) {
        const id = str(i.id);
        if (id === null) continue;
        const done = mapped(ctx, ws.id, SOURCE, "issue", id);
        if (done !== null) {
            issues.set(id, done);
            report.issues.skipped++;
            continue;
        }
        const team = teams.get(str(obj(i.team).id) ?? "");
        const stateId = states.get(str(obj(i.state).id) ?? "");
        if (team === undefined || stateId === undefined) {
            report.warnings.push(
                `skipped ${str(i.identifier) ?? id}: its team or state is not in the export`,
            );
            continue;
        }
        const created = ms(i.createdAt, now);
        const row = insertImported(ctx, team, Number(i.number), {
            title: title(i.title),
            stateId,
            createdAt: created,
            updatedAt: ms(i.updatedAt, created),
        });
        const assignee = person(i.assignee);
        const creator = person(i.creator);
        const project = projects.get(str(obj(i.project).id) ?? "") ?? null;
        const milestone = milestones.get(str(obj(i.projectMilestone).id) ?? "");
        const priority = Number(i.priority);
        const estimate = Number(i.estimate);
        ctx.db.run(
            `UPDATE issues SET description = $d, priority = $p, estimate = $e, assignee_id = $a, creator_id = $c,
                external_creator = $ec, due_date = $due, project_id = $proj, milestone_id = $m,
                started_at = $sa, completed_at = $ca, canceled_at = $xa WHERE id = $id`,
            {
                id: row.id,
                d: body(i.description),
                p: Number.isInteger(priority) && priority >= 0 && priority <= 4 ? priority : 0,
                e:
                    Number.isFinite(estimate) && estimate >= 0
                        ? Math.min(100, Math.round(estimate))
                        : null,
                a: assignee.id,
                c: creator.id,
                ec: creator.id === null ? creator.name : null,
                due: day(i.dueDate),
                proj: project,
                m: milestone && milestone.project === project ? milestone.id : null,
                sa: optionalMs(i.startedAt),
                ca: optionalMs(i.completedAt),
                xa: optionalMs(i.canceledAt),
            },
        );
        for (const l of nodes(i.labels)) {
            const lid = labels.get(str(l.id) ?? "");
            if (lid !== undefined)
                ctx.db.run(
                    "INSERT OR IGNORE INTO issue_labels (issue_id, label_id) VALUES ($i, $l)",
                    { i: row.id, l: lid },
                );
        }
        for (const cm of nodes(i.comments)) {
            const text = body(cm.body, 20_000);
            const cid = str(cm.id);
            if (text === "" || cid === null || mapped(ctx, ws.id, SOURCE, "comment", cid) !== null)
                continue;
            const author = person(cm.user);
            const c = ctx.db.run(
                "INSERT INTO comments (issue_id, author_id, external_author, body, created_at) VALUES ($i, $a, $x, $b, $t)",
                {
                    i: row.id,
                    a: author.id,
                    x: author.id === null ? (author.name ?? "someone") : null,
                    b: text,
                    t: ms(cm.createdAt, created),
                },
            );
            remember(ctx, ws.id, SOURCE, "comment", cid, c.id);
            report.comments++;
        }
        activity(
            ctx,
            null,
            row.id,
            "imported",
            { from: "Linear", identifier: str(i.identifier) },
            "linear",
        );
        remember(ctx, ws.id, SOURCE, "issue", id, row.id);
        issues.set(id, row.id);
        report.issues.created++;
    }
    for (const i of issuesIn) {
        const local = issues.get(str(i.id) ?? "");
        if (local === undefined) continue;
        const parent = issues.get(str(obj(i.parent).id) ?? "");
        if (parent !== undefined && parent !== local)
            ctx.db.run("UPDATE issues SET parent_id = $p WHERE id = $id AND parent_id IS NULL", {
                id: local,
                p: parent,
            });
        for (const r of nodes(i.relations)) {
            const other = issues.get(str(obj(r.relatedIssue).id) ?? "");
            const type = RELATIONS[String(r.type)];
            if (other === undefined || type === undefined || other === local) continue;
            const added = ctx.db.run(
                `INSERT OR IGNORE INTO relations (issue_id, other_id, type, created_at)
                 SELECT $a, $b, $t, $now WHERE NOT EXISTS (SELECT 1 FROM relations WHERE type = $t AND
                    ((issue_id = $b AND other_id = $a AND $t <> 'duplicates') OR (issue_id = $a AND other_id = $b)))`,
                { a: local, b: other, t: type, now },
            );
            report.relations += added.changes;
        }
    }
    return report;
}

// --- reading from Linear's API --------------------------------------------------------------

export const LINEAR_API = "https://api.linear.app/graphql";

const QUERIES: Record<string, string> = {
    teams: `query ($after: String) { teams(first: 50, after: $after) { nodes { id key name private
        states { nodes { id name type position } } } pageInfo { hasNextPage endCursor } } }`,
    users: `query ($after: String) { users(first: 100, after: $after) { nodes { id name displayName email }
        pageInfo { hasNextPage endCursor } } }`,
    issueLabels: `query ($after: String) { issueLabels(first: 100, after: $after) { nodes { id name color }
        pageInfo { hasNextPage endCursor } } }`,
    projects: `query ($after: String) { projects(first: 50, after: $after) { nodes { id name description state
        targetDate lead { id } projectMilestones { nodes { id name targetDate } } }
        pageInfo { hasNextPage endCursor } } }`,
    issues: `query ($after: String) { issues(first: 50, after: $after, includeArchived: false) { nodes {
        id identifier number title description priority estimate dueDate createdAt updatedAt startedAt
        completedAt canceledAt team { id } state { id } assignee { id } creator { id } parent { id }
        project { id } projectMilestone { id } labels { nodes { id } }
        comments(first: 100) { nodes { id body createdAt user { id } }
            pageInfo { hasNextPage endCursor } }
        relations(first: 50) { nodes { type relatedIssue { id } } } }
        pageInfo { hasNextPage endCursor } } }`,
};

/** One issue's comments after the first 100, which come with the issue itself. */
const MORE_COMMENTS = `query ($id: String!, $after: String) { issue(id: $id) {
    comments(first: 100, after: $after) { nodes { id body createdAt user { id } }
        pageInfo { hasNextPage endCursor } } } }`;

const MAX_PAGES = 2000;

/**
 * Reads everything the importer needs from Linear's GraphQL API, read-only, page by page. The
 * key is sent only to api.linear.app; redirects are refused.
 */
export async function fetchLinear(
    key: string,
    opts: { fetch?: typeof fetch; log?: (line: string) => void } = {},
): Promise<LinearExport> {
    const fetchFn = opts.fetch ?? fetch;
    const ask = async (query: string, variables: Record<string, unknown>) => {
        const res = await fetchFn(LINEAR_API, {
            method: "POST",
            headers: { authorization: key, "content-type": "application/json" },
            body: JSON.stringify({ query, variables }),
            redirect: "error",
            signal: AbortSignal.timeout(30_000),
        });
        const answer = obj(await res.json().catch(() => ({})));
        if (!res.ok || Array.isArray(answer.errors)) {
            const first = obj((answer.errors as unknown[] | undefined)?.[0]).message;
            throw new ImportError(
                `Linear answered ${res.status}${first ? `: ${String(first)}` : ""}`,
            );
        }
        return obj(answer.data);
    };
    const out: Record<string, { nodes: unknown[] }> = {};
    for (const [name, query] of Object.entries(QUERIES)) {
        const all: unknown[] = [];
        let after: string | null = null;
        for (let page = 0; page < MAX_PAGES; page++) {
            const conn = obj((await ask(query, { after }))[name]);
            all.push(...nodes(conn));
            const info = obj(conn.pageInfo);
            if (info.hasNextPage !== true || typeof info.endCursor !== "string") break;
            after = info.endCursor;
        }
        opts.log?.(`${name}: ${all.length}`);
        out[name] = { nodes: all };
    }
    let more = 0;
    for (const issue of (out.issues?.nodes ?? []).map(obj)) {
        const first = obj(issue.comments);
        const all: unknown[] = nodes(first);
        let info = obj(first.pageInfo);
        for (let page = 0; page < MAX_PAGES; page++) {
            if (info.hasNextPage !== true || typeof info.endCursor !== "string") break;
            const conn = obj(
                obj((await ask(MORE_COMMENTS, { id: issue.id, after: info.endCursor })).issue)
                    .comments,
            );
            more += nodes(conn).length;
            all.push(...nodes(conn));
            info = obj(conn.pageInfo);
        }
        issue.comments = { nodes: all };
    }
    if (more > 0) opts.log?.(`comments past the first 100 of an issue: ${more}`);
    return out;
}
