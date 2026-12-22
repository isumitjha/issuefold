import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { newSecret } from "../auth.ts";
import { badRequest, conflict, notFound } from "../errors.ts";
import { ipKey } from "../limits.ts";
import {
    activity,
    audit,
    CLOSED_TYPES,
    type Ctx,
    firstState,
    iso,
    type P,
    type StateRow,
    type TeamRow,
    type Viewer,
    visibleTeam,
} from "./context.ts";
import { setState } from "./teams.ts";

// GitHub sync: a linked repository sends webhooks to /hooks/github/<id>, signed with that
// link's own secret. Branches and pull requests whose name, title or description mention an
// issue key (ENG-12) are linked to the issue, and pull requests move it along.

export function sign(secret: string, body: string): string {
    return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

/** HMAC-SHA256 check of a webhook body, in constant time. */
export function verifySignature(secret: string, body: string, header: string | null): boolean {
    if (header === null || secret === "") return false;
    const expected = Buffer.from(sign(secret, body));
    const given = Buffer.from(header);
    return given.length === expected.length && timingSafeEqual(given, expected);
}

interface RepoRow {
    id: number;
    workspace_id: number;
    full_name: string;
    secret: string;
    teams: string | null;
    on_open: "started" | "none";
    on_merge: "done" | "none";
    created_at: number;
}

const FULL_NAME = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;

export function webhookUrl(ctx: Ctx, id: number): string {
    return `${ctx.baseUrl}/hooks/github/${id}`;
}

function repoJson(ctx: Ctx, r: RepoRow) {
    const ids = r.teams === null ? null : (JSON.parse(r.teams) as number[]);
    const last = ctx.db.get<{ at: number }>(
        "SELECT MAX(received_at) AS at FROM github_deliveries WHERE repo_id = $r",
        { r: r.id },
    );
    return {
        id: r.id,
        fullName: r.full_name,
        teams:
            ids === null
                ? null
                : ctx.db
                      .all<{ key: string }>(
                          "SELECT key FROM teams WHERE id IN (SELECT value FROM json_each($t)) ORDER BY key",
                          { t: JSON.stringify(ids) },
                      )
                      .map((t) => t.key),
        onOpen: r.on_open,
        onMerge: r.on_merge,
        webhookUrl: webhookUrl(ctx, r.id),
        lastDeliveryAt: iso(last?.at ?? null),
    };
}

function repo(ctx: Ctx, v: Viewer, id: unknown): RepoRow {
    const r = ctx.db.get<RepoRow>(
        "SELECT * FROM github_repos WHERE id = $id AND workspace_id = $w",
        {
            id: Number(id),
            w: v.workspace.id,
        },
    );
    if (r === undefined) throw notFound("no such linked repository");
    return r;
}

function teamIds(ctx: Ctx, v: Viewer, keys: unknown): string | null {
    const list = (keys as string[] | undefined) ?? [];
    return list.length === 0 ? null : JSON.stringify(list.map((k) => visibleTeam(ctx, v, k).id));
}

export function listRepos(ctx: Ctx, v: Viewer) {
    return {
        repos: ctx.db
            .all<RepoRow>("SELECT * FROM github_repos WHERE workspace_id = $w ORDER BY full_name", {
                w: v.workspace.id,
            })
            .map((r) => repoJson(ctx, r)),
    };
}

export function linkRepo(ctx: Ctx, v: Viewer, p: P) {
    const fullName = String(p.fullName).trim();
    if (!FULL_NAME.test(fullName)) throw badRequest("fullName must look like owner/name");
    if (
        ctx.db.get("SELECT 1 FROM github_repos WHERE workspace_id = $w AND full_name = $n", {
            w: v.workspace.id,
            n: fullName,
        })
    )
        throw conflict(`${fullName} is already linked`);
    const secret = newSecret();
    const { id } = ctx.db.run(
        `INSERT INTO github_repos (workspace_id, full_name, secret, teams, on_open, on_merge, created_at)
         VALUES ($w, $n, $s, $t, $o, $m, $now)`,
        {
            w: v.workspace.id,
            n: fullName,
            s: secret,
            t: teamIds(ctx, v, p.teams),
            o: (p.onOpen as string | undefined) ?? "started",
            m: (p.onMerge as string | undefined) ?? "done",
            now: ctx.now(),
        },
    );
    audit(ctx, v, v.workspace.id, "github.link", fullName);
    return { repo: repoJson(ctx, repo(ctx, v, id)), secret };
}

export function updateRepo(ctx: Ctx, v: Viewer, p: P) {
    const r = repo(ctx, v, p.repo);
    ctx.db.run("UPDATE github_repos SET teams = $t, on_open = $o, on_merge = $m WHERE id = $id", {
        id: r.id,
        t: p.teams === undefined ? r.teams : teamIds(ctx, v, p.teams),
        o: (p.onOpen as string | undefined) ?? r.on_open,
        m: (p.onMerge as string | undefined) ?? r.on_merge,
    });
    audit(ctx, v, v.workspace.id, "github.update", r.full_name, {
        onOpen: p.onOpen,
        onMerge: p.onMerge,
        teams: p.teams,
    });
    return { repo: repoJson(ctx, repo(ctx, v, r.id)) };
}

export function unlinkRepo(ctx: Ctx, v: Viewer, p: P) {
    const r = repo(ctx, v, p.repo);
    ctx.db.run("DELETE FROM github_repos WHERE id = $id", { id: r.id });
    audit(ctx, v, v.workspace.id, "github.unlink", r.full_name);
    return { removed: r.id };
}

// --- webhooks -------------------------------------------------------------------------------

const KEY_IN_TEXT = /(?<![A-Za-z0-9])([A-Za-z][A-Za-z0-9]{1,6})-(\d{1,9})(?![A-Za-z0-9])/g;

/** Issue keys mentioned in branch names, titles and descriptions, at most 20. */
export function mentionedKeys(...texts: (string | null | undefined)[]): string[] {
    const keys = new Set<string>();
    for (const t of texts) {
        for (const m of (t ?? "").slice(0, 65_536).matchAll(KEY_IN_TEXT)) {
            keys.add(`${(m[1] as string).toUpperCase()}-${Number(m[2])}`);
            if (keys.size >= 20) return [...keys];
        }
    }
    return [...keys];
}

export interface Delivery {
    event: string | null;
    id: string | null;
    signature: string | null;
    body: string;
    ip: string;
}

export interface HookResult {
    status: number;
    message: string;
    linked?: string[];
    moved?: string[];
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
    typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : {};
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** Issues of the repository's workspace (and its teams, if it names any) for the keys. */
function issuesFor(ctx: Ctx, r: RepoRow, keys: string[]) {
    const allowed = r.teams === null ? null : (JSON.parse(r.teams) as number[]);
    const out: { id: number; key: string; team: TeamRow; state: StateRow }[] = [];
    for (const key of keys) {
        const [teamKey, n] = key.split("-") as [string, string];
        const named = ctx.db.get<TeamRow>(
            "SELECT * FROM teams WHERE workspace_id = $w AND key = $k",
            {
                w: r.workspace_id,
                k: teamKey,
            },
        );
        if (named === undefined) continue;
        const at = { t: named.id, n: Number(n) };
        // A key the issue had before it moved to another team still finds it.
        const issue =
            ctx.db.get<{ id: number; state_id: number; team_id: number }>(
                "SELECT id, state_id, team_id FROM issues WHERE team_id = $t AND number = $n",
                at,
            ) ??
            ctx.db.get<{ id: number; state_id: number; team_id: number }>(
                `SELECT i.id, i.state_id, i.team_id FROM issue_aliases a JOIN issues i ON i.id = a.issue_id
                 WHERE a.team_id = $t AND a.number = $n`,
                at,
            );
        if (issue === undefined || (allowed !== null && !allowed.includes(issue.team_id))) continue;
        if (out.some((o) => o.id === issue.id)) continue;
        const team =
            issue.team_id === named.id
                ? named
                : (ctx.db.get<TeamRow>("SELECT * FROM teams WHERE id = $t", {
                      t: issue.team_id,
                  }) as TeamRow);
        const state = ctx.db.get<StateRow>("SELECT * FROM states WHERE id = $s", {
            s: issue.state_id,
        }) as StateRow;
        out.push({ id: issue.id, key, team, state });
    }
    return out;
}

function link(
    ctx: Ctx,
    r: RepoRow,
    issueId: number,
    kind: "branch" | "pr",
    ref: string,
    fields: { title: string; url: string; state: string; author: string | null },
): boolean {
    const existing = ctx.db.get<{ id: number }>(
        "SELECT id FROM github_links WHERE issue_id = $i AND repo_id = $r AND kind = $k AND ref = $ref",
        { i: issueId, r: r.id, k: kind, ref },
    );
    const fieldParams = {
        title: fields.title.slice(0, 300),
        url: fields.url,
        state: fields.state,
        author: fields.author,
        now: ctx.now(),
    };
    if (existing) {
        ctx.db.run(
            "UPDATE github_links SET title = $title, url = $url, state = $state, author = $author, updated_at = $now WHERE id = $id",
            { ...fieldParams, id: existing.id },
        );
        return false;
    }
    ctx.db.run(
        `INSERT INTO github_links (issue_id, repo_id, kind, ref, title, url, state, author, updated_at)
         VALUES ($i, $r, $k, $ref, $title, $url, $state, $author, $now)`,
        { ...fieldParams, i: issueId, r: r.id, k: kind, ref },
    );
    activity(ctx, null, issueId, "github", { linked: kind, ref, repo: r.full_name }, "github");
    return true;
}

/** Only links to github.com are kept; anything else in a payload is not trusted as a link. */
function githubUrl(value: unknown, fallback: string): string {
    const s = str(value);
    return s !== null && /^https:\/\/github\.com\/[\w./%#?=&-]*$/.test(s) ? s : fallback;
}

/**
 * Handles one webhook delivery for linked repository `repoId`: checks its signature with that
 * link's secret before reading anything in it, ignores repeated deliveries, then links and
 * moves issues.
 */
export function handleWebhook(ctx: Ctx, repoId: number, d: Delivery): HookResult {
    ctx.limiter.take("webhookIp", ipKey(d.ip));
    const r = ctx.db.get<RepoRow>("SELECT * FROM github_repos WHERE id = $id", { id: repoId });
    if (r === undefined) return { status: 404, message: "no such linked repository" };
    if (!verifySignature(r.secret, d.body, d.signature)) {
        audit(ctx, null, r.workspace_id, "github.bad_signature", r.full_name, { ip: d.ip });
        return { status: 401, message: "signature does not match" };
    }
    if (d.id === null || !/^[\w-]{1,100}$/.test(d.id))
        return { status: 400, message: "missing X-GitHub-Delivery" };
    // The delivery ID header is not signed, so the body's own digest is remembered too: a
    // captured delivery sent again under a new ID is still recognised.
    const seen = (key: string) =>
        ctx.db.run(
            "INSERT OR IGNORE INTO github_deliveries (repo_id, delivery, received_at) VALUES ($r, $d, $now)",
            { r: r.id, d: key, now: ctx.now() },
        ).changes === 0;
    const repeatedId = seen(d.id);
    const repeatedBody = seen(
        `sha256:${createHash("sha256").update(`${d.event}\u0000${d.body}`).digest("hex")}`,
    );
    if (repeatedId || repeatedBody) return { status: 200, message: "already handled" };
    let payload: Obj;
    try {
        payload = obj(JSON.parse(d.body));
    } catch {
        return { status: 400, message: "the body is not JSON" };
    }
    const repoName = str(obj(payload.repository).full_name);
    if (repoName === null || repoName.toLowerCase() !== r.full_name.toLowerCase())
        return { status: 400, message: `this hook is for ${r.full_name}` };
    const base = `https://github.com/${r.full_name}`;
    if (d.event === "ping") return { status: 200, message: "pong" };
    if (d.event === "create" || d.event === "delete") {
        const ref = str(payload.ref);
        if (payload.ref_type !== "branch" || ref === null)
            return { status: 202, message: "ignored" };
        const linked: string[] = [];
        for (const issue of issuesFor(ctx, r, mentionedKeys(ref))) {
            link(ctx, r, issue.id, "branch", ref.slice(0, 250), {
                title: ref,
                url: `${base}/tree/${encodeURIComponent(ref)}`,
                state: d.event === "create" ? "open" : "deleted",
                author: str(obj(payload.sender).login),
            });
            linked.push(issue.key);
        }
        return { status: 200, message: "ok", linked };
    }
    if (d.event !== "pull_request") return { status: 202, message: "ignored" };
    const action = str(payload.action) ?? "";
    const pr = obj(payload.pull_request);
    const number = Number(pr.number ?? payload.number);
    if (!Number.isSafeInteger(number)) return { status: 400, message: "no pull request number" };
    const head = obj(pr.head);
    const fromFork = str(obj(head.repo).full_name)?.toLowerCase() !== r.full_name.toLowerCase();
    const merged = action === "closed" && pr.merged === true;
    const state = merged ? "merged" : str(pr.state) === "closed" ? "closed" : "open";
    const keys = mentionedKeys(str(head.ref), str(pr.title), str(pr.body));
    const linked: string[] = [];
    const moved: string[] = [];
    for (const issue of issuesFor(ctx, r, keys)) {
        link(ctx, r, issue.id, "pr", String(number), {
            title: str(pr.title) ?? `#${number}`,
            url: githubUrl(pr.html_url, `${base}/pull/${number}`),
            state,
            author: str(obj(pr.user).login),
        });
        linked.push(issue.key);
        let target: StateRow | null = null;
        // Only forward: an opened PR starts work that has not started; a merge finishes work
        // that is not closed. Opening a PR from a fork moves nothing: anyone can open one.
        if (
            ["opened", "reopened", "ready_for_review"].includes(action) &&
            r.on_open === "started" &&
            !fromFork
        ) {
            if (issue.state.type === "backlog" || issue.state.type === "unstarted")
                target = firstState(ctx, issue.team.id, "started");
        } else if (merged && r.on_merge === "done" && !CLOSED_TYPES.has(issue.state.type)) {
            target = firstState(ctx, issue.team.id, "done");
        }
        if (target && setState(ctx, null, issue.id, target, "github")) moved.push(issue.key);
    }
    return { status: 200, message: "ok", linked, moved };
}
