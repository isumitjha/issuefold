import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import type { TeamRow } from "../src/core/context.ts";
import { flatten, importGithub } from "../src/importer/github.ts";
import { fetchLinear, importLinear, LINEAR_API } from "../src/importer/linear.ts";
import { Browser, OPERATOR, signIn, type World, world } from "./helpers.ts";

const W = { workspace: "acme" };
const read = (path: string) =>
    JSON.parse(readFileSync(new URL(`./fixtures/${path}`, import.meta.url), "utf8"));
const linear = () => read("linear/export.json");

/** Everything in the database that an import could change, to prove a dry run changes nothing. */
function snapshot(w: World): string {
    const tables = [
        "teams",
        "states",
        "labels",
        "projects",
        "milestones",
        "issues",
        "issue_labels",
        "relations",
        "comments",
        "activity",
        "import_map",
        "users",
    ];
    return JSON.stringify(tables.map((t) => w.app.db.all(`SELECT * FROM ${t} ORDER BY rowid`)));
}

describe("importing from Linear", () => {
    it("reports what it would do in a dry run and changes nothing", () => {
        const w = world();
        const before = snapshot(w);
        const report = w.app.db.rollback(() => importLinear(w.app.ctx, w.ws, linear(), true));
        expect(report).toMatchObject({
            source: "linear",
            dryRun: true,
            teams: { created: ["APP"], matched: ["SEC"] },
            labels: 2,
            projects: 1,
            milestones: 1,
            issues: { created: 4, skipped: 0 },
            comments: 2,
            relations: 2,
            unmatchedPeople: ["contractor"],
        });
        expect(snapshot(w)).toBe(before);
    });

    it("imports teams, states, labels, projects, issues, sub-issues, relations and comments", () => {
        const w = world();
        w.app.db.tx(() => importLinear(w.app.ctx, w.ws, linear(), false));
        const app = w
            .call(OPERATOR, "listTeams", W)
            .data.teams.find((t: { key: string }) => t.key === "APP");
        expect(
            app.states.map((s: { name: string; type: string }) => `${s.name}:${s.type}`),
        ).toEqual([
            "Triage:backlog",
            "Backlog:backlog",
            "Todo:unstarted",
            "In Progress:started",
            "Done:done",
            "Canceled:canceled",
            "Duplicate:canceled",
        ]);
        const d = w.call(OPERATOR, "getIssue", { ...W, issue: "APP-101" }).data;
        expect(d.issue).toMatchObject({
            key: "APP-101",
            title: "Sign-up form loses input on back",
            state: { name: "In Progress", type: "started" },
            priority: "high",
            estimate: 3,
            dueDate: "2026-07-01",
            assignee: "ben",
            creator: "contractor",
            // "Bug" is the workspace's own "bug" label: names match whatever their case.
            labels: ["bug", "Performance  speed"],
            project: { name: "Onboarding revamp" },
            milestone: "Beta",
            createdAt: "2026-03-02T10:00:00.000Z",
            startedAt: "2026-03-03T09:00:00.000Z",
        });
        expect(d.subIssues.map((i: { key: string }) => i.key)).toEqual(["APP-103"]);
        expect(
            d.relations.map(
                (r: { type: string; issue: { key: string } }) => `${r.type} ${r.issue.key}`,
            ),
        ).toEqual(["blocks APP-102", "related APP-102"]);
        expect(
            d.comments.map((c: { author: string; body: string }) => `${c.author}: ${c.body}`),
        ).toEqual(["ben: Reproduced on mobile too.", "contractor: I can take this next week."]);
        // Keys stay the same, and new issues continue after the highest one.
        expect(w.issue("APP", "New")).toBe("APP-104");
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: "SEC-7" }).data.issue.state.name).toBe(
            "Needs review",
        );
        // A colour that is not a colour is replaced; the label still comes over.
        const odd = w
            .call(OPERATOR, "listLabels", W)
            .data.labels.find((l: { name: string }) => l.name === "Odd colour");
        expect(odd.color).toMatch(/^#[0-9a-f]{6}$/);
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: "APP-102" }).data.issue.state.name).toBe(
            "Triage",
        );
    });

    it("refuses to merge a private Linear team into a public one unless told to", async () => {
        const w = world();
        const data = linear();
        // Linear's private team has the key of the workspace's public team ENG.
        const team = data.teams.nodes[0];
        team.key = "ENG";
        team.private = true;
        data.issues.nodes[0].title = "Confidential layoffs";
        const dry = w.app.db.rollback(() => importLinear(w.app.ctx, w.ws, data, true));
        expect(dry.refused).toEqual([
            expect.stringContaining("Linear's team ENG is private, but ENG here is public"),
        ]);
        expect(dry.teams.matched).toEqual(["SEC"]);
        expect(() => w.app.db.tx(() => importLinear(w.app.ctx, w.ws, data, false))).toThrow(
            "--merge-private-into-public",
        );
        expect(
            w.call(w.session("ben"), "searchIssues", { ...W, q: "layoffs" }).data.results,
        ).toEqual([]);
        // From the command line the dry run says so loudly and fails.
        const dir = mkdtempSync(join(tmpdir(), "issuefold-linear-"));
        const err: string[] = [];
        const io = {
            env: { ISSUEFOLD_DATA_DIR: dir },
            out: () => {},
            err: (t: string) => err.push(t),
        };
        await main(
            [
                "create-workspace",
                "--slug",
                "acme",
                "--name",
                "Acme",
                "--admin-email",
                "ada@example.com",
                "--yes",
            ],
            io,
        );
        await main(
            [
                "create-team",
                "--workspace",
                "acme",
                "--key",
                "ENG",
                "--name",
                "Engineering",
                "--yes",
            ],
            io,
        );
        const file = join(dir, "export.json");
        writeFileSync(file, JSON.stringify(data));
        expect(await main(["import", "linear", "--workspace", "acme", "--file", file], io)).toBe(1);
        expect(err.join("")).toContain("REFUSED: Linear's team ENG is private");
        expect(
            await main(["import", "linear", "--workspace", "acme", "--file", file, "--yes"], io),
        ).toBe(1);
        // Told to, it merges and still warns.
        const forced = w.app.db.tx(() =>
            importLinear(w.app.ctx, w.ws, data, false, { privateIntoPublic: true }),
        );
        expect(forced.warnings).toEqual([
            expect.stringContaining("--merge-private-into-public was given"),
        ]);
        expect(forced.teams.matched).toEqual(["ENG", "SEC"]);
    });

    it("adds only what is new when run again", () => {
        const w = world();
        w.app.db.tx(() => importLinear(w.app.ctx, w.ws, linear(), false));
        const again = w.app.db.tx(() => importLinear(w.app.ctx, w.ws, linear(), false));
        expect(again).toMatchObject({
            issues: { created: 0, skipped: 4 },
            comments: 0,
            relations: 0,
            projects: 0,
            labels: 0,
        });
        expect(w.call(OPERATOR, "listIssues", { ...W, team: "APP" }).data.issues).toHaveLength(3);
    });

    it("escapes imported text in pages", async () => {
        const w = world();
        w.app.db.tx(() => importLinear(w.app.ctx, w.ws, linear(), false));
        const b = new Browser(w.app);
        await signIn(b, w, "ada");
        await b.get("/acme/issue/APP-101");
        expect(b.lastHtml).toContain("&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;");
        expect(b.lastHtml).not.toContain("<script>alert");
    });

    it("reads the export from Linear's API page by page, and reports its errors", async () => {
        const full = linear();
        const calls: { url: string; auth: string | null; after: unknown }[] = [];
        const fake = (async (url: string | URL | Request, init?: RequestInit) => {
            const req = JSON.parse(String(init?.body)) as {
                query: string;
                variables: { after: string | null };
            };
            calls.push({
                url: String(url),
                auth: new Headers(init?.headers).get("authorization"),
                after: req.variables.after,
            });
            const name = /\{\s*(\w+)\(/.exec(req.query)?.[1] as string;
            const all = full[name].nodes as unknown[];
            // Two pages for issues, one for the rest.
            const half =
                name === "issues" && req.variables.after === null
                    ? all.slice(0, 2)
                    : name === "issues"
                      ? all.slice(2)
                      : all;
            const more = name === "issues" && req.variables.after === null;
            return new Response(
                JSON.stringify({
                    data: {
                        [name]: {
                            nodes: half,
                            pageInfo: { hasNextPage: more, endCursor: more ? "cursor-2" : null },
                        },
                    },
                }),
            );
        }) as typeof fetch;
        const data = await fetchLinear("lin_api_test", { fetch: fake });
        expect((data.issues as { nodes: unknown[] }).nodes).toHaveLength(4);
        expect(calls.every((c) => c.url === LINEAR_API && c.auth === "lin_api_test")).toBe(true);
        expect(calls.filter((c) => c.after === "cursor-2")).toHaveLength(1);
        const failing = (async () =>
            new Response(JSON.stringify({ errors: [{ message: "Authentication required" }] }), {
                status: 401,
            })) as typeof fetch;
        await expect(fetchLinear("bad", { fetch: failing })).rejects.toThrow(
            "Linear answered 401: Authentication required",
        );
    });
    it("reads every comment of an issue that has more than one page of them", async () => {
        const full = linear();
        const comment = (n: number) => ({
            id: `c-more-${n}`,
            body: `Comment ${n}`,
            createdAt: `2026-03-0${3 + n}T10:00:00.000Z`,
            user: { id: "u-ben" },
        });
        const [first] = full.issues.nodes;
        first.comments.pageInfo = { hasNextPage: true, endCursor: "comments-1" };
        const asked: { id: unknown; after: unknown }[] = [];
        const fake = (async (_url: string | URL | Request, init?: RequestInit) => {
            const req = JSON.parse(String(init?.body)) as {
                query: string;
                variables: { id?: string; after: string | null };
            };
            const name = /\{\s*(\w+)\(/.exec(req.query)?.[1] as string;
            if (name !== "issue")
                return new Response(
                    JSON.stringify({ data: { [name]: { ...full[name], pageInfo: {} } } }),
                );
            asked.push({ id: req.variables.id, after: req.variables.after });
            const more = req.variables.after === "comments-1";
            return new Response(
                JSON.stringify({
                    data: {
                        issue: {
                            comments: {
                                nodes: more ? [comment(1), comment(2)] : [comment(3)],
                                pageInfo: {
                                    hasNextPage: more,
                                    endCursor: more ? "comments-2" : null,
                                },
                            },
                        },
                    },
                }),
            );
        }) as typeof fetch;
        const data = await fetchLinear("lin_api_test", { fetch: fake });
        // Only the issue with more comments costs extra requests.
        expect(asked).toEqual([
            { id: "i-101", after: "comments-1" },
            { id: "i-101", after: "comments-2" },
        ]);
        const w = world();
        const report = w.app.db.tx(() => importLinear(w.app.ctx, w.ws, data, false));
        expect(report.comments).toBe(5);
        expect(
            w
                .call(OPERATOR, "getIssue", { ...W, issue: "APP-101" })
                .data.comments.map((c: { body: string }) => c.body),
        ).toEqual([
            "Reproduced on mobile too.",
            "I can take this next week.",
            "Comment 1",
            "Comment 2",
            "Comment 3",
        ]);
    });
});

describe("importing from GitHub Issues", () => {
    const team = (w: World) =>
        w.app.db.get<TeamRow>("SELECT * FROM teams WHERE key = 'ENG'") as TeamRow;
    const issues = () => flatten(read("github-issues/issues.json"), "issues");
    const comments = () => flatten(read("github-issues/comments.json"), "comments");

    it("is a dry run that changes nothing, then imports issues, labels, milestones and comments", () => {
        const w = world();
        const before = snapshot(w);
        const dry = w.app.db.rollback(() =>
            importGithub(w.app.ctx, w.ws, team(w), "acme/web", issues(), comments(), true),
        );
        expect(dry).toMatchObject({
            dryRun: true,
            issues: { created: 3, skipped: 0 },
            comments: 2,
            labels: 2,
            projects: 1,
            milestones: 1,
            unmatchedPeople: ["@outside-reporter"],
        });
        expect(snapshot(w)).toBe(before);
        w.app.db.tx(() =>
            importGithub(w.app.ctx, w.ws, team(w), "acme/web", issues(), comments(), false),
        );
        const get = (key: string) => w.call(OPERATOR, "getIssue", { ...W, issue: key }).data;
        expect(get("ENG-12").issue).toMatchObject({
            title: "Dark mode for the settings page",
            state: { name: "Todo" },
            assignee: "dee",
            creator: "ben",
            labels: ["enhancement", "ui"],
            milestone: "v2.0",
            project: { name: "acme/web" },
        });
        expect(get("ENG-12").issue.description).toContain(
            "Imported from https://github.com/acme/web/issues/12",
        );
        expect(get("ENG-14").issue).toMatchObject({
            state: { name: "Done" },
            creator: "outside-reporter",
            completedAt: "2026-01-20T09:00:00.000Z",
        });
        expect(get("ENG-15").issue.state.name).toBe("Canceled");
        expect(get("ENG-14").comments.map((c: { author: string }) => c.author)).toEqual([
            "outside-reporter",
        ]);
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: "ENG-13" }).status).toBe(404);
        const again = w.app.db.tx(() =>
            importGithub(w.app.ctx, w.ws, team(w), "acme/web", issues(), comments(), false),
        );
        expect(again).toMatchObject({ issues: { created: 0, skipped: 3 }, comments: 0 });
    });

    it("runs from the command line as a dry run unless --yes is given", async () => {
        const dir = mkdtempSync(join(tmpdir(), "issuefold-import-"));
        const env = { ISSUEFOLD_DATA_DIR: dir, ISSUEFOLD_BASE_URL: "https://issues.example.com" };
        const out: string[] = [];
        const err: string[] = [];
        const io = { env, out: (t: string) => out.push(t), err: (t: string) => err.push(t) };
        await main(
            [
                "create-workspace",
                "--slug",
                "acme",
                "--name",
                "Acme",
                "--admin-email",
                "ada@example.com",
                "--yes",
            ],
            io,
        );
        await main(
            ["create-team", "--workspace", "acme", "--key", "WEB", "--name", "Web", "--yes"],
            io,
        );
        const file = join(dir, "issues.json");
        writeFileSync(
            file,
            readFileSync(new URL("./fixtures/github-issues/issues.json", import.meta.url)),
        );
        out.length = 0;
        const args = [
            "import",
            "github",
            "--workspace",
            "acme",
            "--team",
            "WEB",
            "--repo",
            "acme/web",
            "--issues",
            file,
        ];
        expect(await main(args, io), err.join("")).toBe(0);
        expect(JSON.parse(out.join(""))).toMatchObject({ dryRun: true, issues: { created: 3 } });
        expect(err.join("")).toContain("Dry run");
        out.length = 0;
        await main(["list-issues", "--workspace", "acme"], io);
        expect(JSON.parse(out.join("")).issues).toEqual([]);
        expect(await main([...args, "--yes"], io)).toBe(0);
        out.length = 0;
        await main(["list-issues", "--workspace", "acme", "--open", "false"], io);
        expect(
            JSON.parse(out.join(""))
                .issues.map((i: { key: string }) => i.key)
                .sort(),
        ).toEqual(["WEB-14", "WEB-15"]);
        err.length = 0;
        expect(await main(["import", "linear", "--workspace", "acme"], { ...io, env })).toBe(1);
        expect(err.join("")).toContain("LINEAR_API_KEY");
    });
});
