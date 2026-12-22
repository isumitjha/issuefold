import {
    activity,
    type Ctx,
    firstState,
    type TeamRow,
    type WorkspaceRow,
} from "../core/context.ts";
import { insertProject } from "../core/projects.ts";
import { ensureLabel } from "../core/teams.ts";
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
    obj,
    optionalMs,
    type Report,
    remember,
    str,
    title,
} from "./common.ts";

// Imports a repository's issues from GitHub: the answers of GET /repos/{owner}/{repo}/issues
// and /issues/comments, as `gh api --paginate --slurp` saves them. Pull requests in the list
// are skipped. People are matched to members by handle (their GitHub login); nobody gets an
// account or a role from an import.

const SOURCE = "github";

/** One page or several (from --slurp): the items, flattened. */
export function flatten(value: unknown, what: string): Record<string, unknown>[] {
    if (!Array.isArray(value))
        throw new ImportError(`${what} must be a JSON array (or an array of pages)`);
    return value.flatMap((v) => (Array.isArray(v) ? v : [v])).map(obj);
}

export function importGithub(
    ctx: Ctx,
    ws: WorkspaceRow,
    team: TeamRow,
    repo: string,
    issuesIn: Record<string, unknown>[],
    commentsIn: Record<string, unknown>[],
    dryRun: boolean,
): Report {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new ImportError("--repo must look like owner/name");
    const report = emptyReport(SOURCE, dryRun);
    report.teams.matched.push(team.key);
    const now = ctx.now();
    const open = firstState(ctx, team.id, "unstarted") ?? firstState(ctx, team.id, "backlog");
    const done = firstState(ctx, team.id, "done");
    const canceled = firstState(ctx, team.id, "canceled") ?? done;
    if (open === null || done === null || canceled === null)
        throw new ImportError(`${team.key} needs an open and a done state`);

    const member = (login: unknown): number | null => {
        const l = str(login);
        if (l === null) return null;
        const u = ctx.db.get<{ id: number }>(
            "SELECT id FROM users WHERE workspace_id = $w AND handle = $h",
            { w: ws.id, h: l },
        );
        if (u === undefined && !report.unmatchedPeople.includes(`@${l}`))
            report.unmatchedPeople.push(`@${l}`);
        return u?.id ?? null;
    };

    let project: number | null = null;
    const milestone = (m: Record<string, unknown>): number | null => {
        const name = title(m.title).slice(0, 80);
        if (str(m.title) === null) return null;
        if (project === null) {
            const pname = repo.slice(0, 80);
            project =
                ctx.db.get<{ id: number }>(
                    "SELECT id FROM projects WHERE workspace_id = $w AND name = $n",
                    { w: ws.id, n: pname },
                )?.id ?? null;
            if (project === null) {
                project = insertProject(ctx, ws.id, pname, {
                    description: `Milestones of https://github.com/${repo}`,
                    status: "started",
                });
                report.projects++;
            }
        }
        const found = ctx.db.get<{ id: number }>(
            "SELECT id FROM milestones WHERE project_id = $p AND name = $n",
            { p: project, n: name },
        );
        if (found) return found.id;
        report.milestones++;
        return ctx.db.run(
            "INSERT INTO milestones (project_id, name, target_date, created_at) VALUES ($p, $n, $t, $now)",
            {
                p: project,
                n: name,
                t: day(m.due_on),
                now,
            },
        ).id;
    };

    const byNumber = new Map<number, number>();
    for (const i of issuesIn) {
        if (i.pull_request !== undefined) continue;
        const id = String(i.id ?? "");
        const number = Number(i.number);
        if (id === "" || !Number.isSafeInteger(number)) {
            report.warnings.push("skipped an issue without an id or number");
            continue;
        }
        const known = mapped(ctx, ws.id, SOURCE, `issue:${repo}`, id);
        if (known !== null) {
            byNumber.set(number, known);
            report.issues.skipped++;
            continue;
        }
        const closed = i.state === "closed";
        const state = !closed ? open : i.state_reason === "not_planned" ? canceled : done;
        const created = ms(i.created_at, now);
        // The issue keeps its GitHub number when the team has it free, so #42 becomes KEY-42.
        const row = insertImported(ctx, team, number, {
            title: title(i.title),
            stateId: state.id,
            createdAt: created,
            updatedAt: ms(i.updated_at, created),
        });
        const url = str(i.html_url) ?? `https://github.com/${repo}/issues/${number}`;
        const description = body(i.body, 49_000);
        const author = obj(i.user).login;
        const creator = member(author);
        const closedAt = closed ? optionalMs(i.closed_at) : null;
        ctx.db.run(
            `UPDATE issues SET description = $d, assignee_id = $a, creator_id = $c, external_creator = $ec,
                milestone_id = $m, project_id = $p, completed_at = $done, canceled_at = $canceled,
                started_at = $started WHERE id = $id`,
            {
                id: row.id,
                d: `${description}${description ? "\n\n" : ""}Imported from ${/^https:\/\/github\.com\//.test(url) ? url : `https://github.com/${repo}/issues/${number}`}`,
                a: member(obj(i.assignee).login),
                c: creator,
                ec: creator === null ? str(author) : null,
                m: i.milestone ? milestone(obj(i.milestone)) : null,
                p: i.milestone && str(obj(i.milestone).title) ? project : null,
                done: state.type === "done" ? closedAt : null,
                canceled: state.type === "canceled" ? closedAt : null,
                started: closedAt,
            },
        );
        for (const l of Array.isArray(i.labels) ? i.labels : []) {
            const name = labelName(typeof l === "string" ? l : obj(l).name);
            if (name === "") continue;
            const before = ctx.db.get(
                "SELECT 1 FROM labels WHERE workspace_id = $w AND name = $n",
                { w: ws.id, n: name },
            );
            const lid = ensureLabel(ctx, ws.id, name, color(obj(l).color));
            if (before === undefined) report.labels++;
            ctx.db.run("INSERT OR IGNORE INTO issue_labels (issue_id, label_id) VALUES ($i, $l)", {
                i: row.id,
                l: lid,
            });
        }
        activity(ctx, null, row.id, "imported", { from: "GitHub", url }, "github");
        remember(ctx, ws.id, SOURCE, `issue:${repo}`, id, row.id);
        byNumber.set(number, row.id);
        report.issues.created++;
    }

    for (const c of commentsIn) {
        const id = String(c.id ?? "");
        const number = Number(/\/issues\/(\d+)$/.exec(str(c.issue_url) ?? "")?.[1]);
        const issue = byNumber.get(number);
        const text = body(c.body, 20_000);
        if (
            id === "" ||
            issue === undefined ||
            text === "" ||
            mapped(ctx, ws.id, SOURCE, `comment:${repo}`, id) !== null
        )
            continue;
        const login = obj(c.user).login;
        const author = member(login);
        const row = ctx.db.run(
            "INSERT INTO comments (issue_id, author_id, external_author, body, created_at) VALUES ($i, $a, $x, $b, $t)",
            {
                i: issue,
                a: author,
                x: author === null ? (str(login) ?? "someone") : null,
                b: text,
                t: ms(c.created_at, now),
            },
        );
        remember(ctx, ws.id, SOURCE, `comment:${repo}`, id, row.id);
        report.comments++;
    }
    return report;
}
