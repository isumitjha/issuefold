import { describe, expect, it } from "vitest";
import { OPERATOR, world } from "./helpers.ts";

const W = { workspace: "acme" };

describe("the workflow", () => {
    it("gives a new team the default states and starts issues in Todo with numbered keys", () => {
        const w = world();
        const team = w
            .call(OPERATOR, "listTeams", W)
            .data.teams.find((t: { key: string }) => t.key === "ENG");
        expect(
            team.states.map((s: { name: string; type: string }) => `${s.name}:${s.type}`),
        ).toEqual([
            "Backlog:backlog",
            "Todo:unstarted",
            "In Progress:started",
            "In Review:started",
            "Done:done",
            "Canceled:canceled",
        ]);
        const a = w.issue("ENG", "First");
        const b = w.issue("ENG", "Second");
        expect([a, b]).toEqual(["ENG-1", "ENG-2"]);
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: "eng-1" }).data.issue.state).toEqual({
            name: "Todo",
            type: "unstarted",
        });
    });

    it("keeps started, completed and canceled times right as an issue moves, and records each move", () => {
        const w = world();
        const key = w.issue("ENG", "Fix login");
        const ben = w.session("ben");
        const move = (state: string) =>
            w.call(ben, "updateIssue", { ...W, issue: key, state }).data.issue;
        w.now.ms += 1000;
        const started = move("In Progress");
        expect(started.startedAt).not.toBeNull();
        expect(started.completedAt).toBeNull();
        w.now.ms += 1000;
        const done = move("Done");
        expect(done.completedAt).not.toBeNull();
        expect(done.startedAt).toBe(started.startedAt);
        const reopened = move("Todo");
        expect([reopened.startedAt, reopened.completedAt]).toEqual([null, null]);
        const canceled = w.call(ben, "closeIssue", {
            ...W,
            issue: key,
            reason: "canceled",
            comment: "Not needed",
        }).data.issue;
        expect(canceled.state.name).toBe("Canceled");
        expect(canceled.canceledAt).not.toBeNull();
        const detail = w.call(ben, "getIssue", { ...W, issue: key }).data;
        expect(
            detail.history
                .filter((h: { kind: string }) => h.kind === "state")
                .map((h: { detail: { to: string } }) => h.detail.to),
        ).toEqual(["In Progress", "Done", "Todo", "Canceled"]);
        expect(detail.comments[0].body).toBe("Not needed");
    });

    it("refuses a state from another team or that does not exist", () => {
        const w = world();
        const key = w.issue("ENG", "x");
        w.call(OPERATOR, "createState", { ...W, team: "SEC", name: "Triage", type: "backlog" });
        const r = w.call(OPERATOR, "updateIssue", { ...W, issue: key, state: "Triage" });
        expect(r.status).toBe(400);
        expect(r.data.error).toContain("no state called Triage");
    });

    it("adds, orders and deletes states, keeping what every workflow needs", () => {
        const w = world();
        const add = w.call(OPERATOR, "createState", {
            ...W,
            team: "ENG",
            name: "QA",
            type: "started",
            position: 4,
        });
        expect(add.data.team.states.map((s: { name: string }) => s.name).slice(2, 5)).toEqual([
            "In Progress",
            "QA",
            "In Review",
        ]);
        const key = w.issue("ENG", "Check it", { state: "QA" });
        const blocked = w.call(OPERATOR, "deleteState", { ...W, team: "ENG", state: "QA" });
        expect(blocked.status).toBe(409);
        expect(blocked.data.error).toContain("moveTo");
        expect(
            w.call(OPERATOR, "deleteState", { ...W, team: "ENG", state: "QA", moveTo: "In Review" })
                .status,
        ).toBe(200);
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: key }).data.issue.state.name).toBe(
            "In Review",
        );
        expect(w.call(OPERATOR, "deleteState", { ...W, team: "ENG", state: "Done" }).status).toBe(
            409,
        );
        expect(
            w.call(OPERATOR, "deleteState", { ...W, team: "ENG", state: "Backlog" }).status,
        ).toBe(200);
        const last = w.call(OPERATOR, "deleteState", { ...W, team: "ENG", state: "Todo" });
        expect(last.status).toBe(409);
        expect(last.data.error).toContain("backlog or unstarted");
        expect(
            w.call(OPERATOR, "createState", { ...W, team: "ENG", name: "done", type: "done" })
                .status,
        ).toBe(409);
    });

    it("sets every field, records the history, and validates each value", () => {
        const w = world();
        const ben = w.session("ben");
        const project = w.call(ben, "createProject", {
            ...W,
            name: "Launch",
            targetDate: "2026-07-01",
        }).data.project;
        w.call(ben, "createMilestone", { ...W, project: project.id, name: "Beta" });
        const r = w.call(ben, "createIssue", {
            ...W,
            team: "ENG",
            title: "  Ship   it ",
            description: "**Bold** plan",
            priority: "high",
            estimate: 3,
            assignee: "me",
            labels: ["bug", "feature"],
            dueDate: "2026-06-30",
            project: project.id,
            milestone: "Beta",
        });
        expect(r.status).toBe(201);
        expect(r.data.issue).toMatchObject({
            title: "Ship it",
            priority: "high",
            estimate: 3,
            assignee: "ben",
            creator: "ben",
            labels: ["bug", "feature"],
            dueDate: "2026-06-30",
            project: { id: project.id, name: "Launch" },
            milestone: "Beta",
            url: "https://issues.example.com/acme/issue/ENG-1",
        });
        expect(
            w.call(ben, "getProject", { ...W, project: project.id }).data.project.progress.issues,
        ).toBe(1);
        const bad = (fields: Record<string, unknown>) =>
            w.call(ben, "updateIssue", { ...W, issue: "ENG-1", ...fields });
        expect(bad({ dueDate: "2026-02-30" }).status).toBe(400);
        expect(bad({ priority: "critical" }).status).toBe(400);
        expect(bad({ labels: ["nope"] }).status).toBe(400);
        expect(bad({ assignee: "nobody-here" }).status).toBe(404);
        expect(bad({ assignee: "dee", milestone: "Gamma" }).status).toBe(400);
        expect(bad({ prUrl: "javascript:alert(1)" }).status).toBe(400);
        expect(bad({ branch: "feature/ENG-1 bad name" }).status).toBe(400);
        expect(bad({ title: "" }).status).toBe(400);
        expect(bad({ unknown: 1 }).status).toBe(400);
        const changed = bad({ assignee: "none", labels: [], project: 0, dueDate: "none" }).data
            .issue;
        expect(changed).toMatchObject({
            assignee: null,
            labels: [],
            project: null,
            milestone: null,
            dueDate: null,
        });
        const kinds = w
            .call(ben, "getIssue", { ...W, issue: "ENG-1" })
            .data.history.map((h: { kind: string }) => h.kind);
        expect(kinds).toEqual(
            expect.arrayContaining(["created", "assignee", "labels", "project", "dueDate"]),
        );
        expect(
            w.call(ben, "getProject", { ...W, project: project.id }).data.project.progress.issues,
        ).toBe(0);
    });

    it("makes sub-issues and never lets an issue become its own ancestor", () => {
        const w = world();
        const parent = w.issue("ENG", "Epic");
        const child = w.issue("ENG", "Part", { parent });
        const grandchild = w.issue("ENG", "Smaller part", { parent: child });
        const d = w.call(OPERATOR, "getIssue", { ...W, issue: parent }).data;
        expect(d.subIssues.map((i: { key: string }) => i.key)).toEqual([child]);
        const loop = w.call(OPERATOR, "updateIssue", { ...W, issue: parent, parent: grandchild });
        expect(loop.status).toBe(400);
        expect(w.call(OPERATOR, "updateIssue", { ...W, issue: parent, parent }).status).toBe(400);
        expect(
            w
                .call(OPERATOR, "listIssues", { ...W, parent: child })
                .data.issues.map((i: { key: string }) => i.key),
        ).toEqual([grandchild]);
    });

    it("relates issues: blocks, blocked by, duplicates and related, shown from both sides", () => {
        const w = world();
        const [a, b, c] = [w.issue("ENG", "A"), w.issue("ENG", "B"), w.issue("ENG", "C")];
        expect(
            w.call(OPERATOR, "addRelation", { ...W, issue: a, type: "blocks", other: b }).status,
        ).toBe(201);
        expect(
            w.call(OPERATOR, "addRelation", { ...W, issue: c, type: "blocked_by", other: b })
                .status,
        ).toBe(201);
        expect(
            w.call(OPERATOR, "addRelation", { ...W, issue: a, type: "related", other: c }).status,
        ).toBe(201);
        expect(
            w.call(OPERATOR, "addRelation", { ...W, issue: c, type: "related", other: a }).status,
        ).toBe(409);
        expect(
            w.call(OPERATOR, "addRelation", { ...W, issue: b, type: "blocks", other: a }).status,
        ).toBe(409);
        expect(
            w.call(OPERATOR, "addRelation", { ...W, issue: a, type: "duplicates", other: a })
                .status,
        ).toBe(400);
        const rel = (key: string) =>
            w
                .call(OPERATOR, "getIssue", { ...W, issue: key })
                .data.relations.map(
                    (r: { type: string; issue: { key: string } }) => `${r.type} ${r.issue.key}`,
                );
        expect(rel(b)).toEqual([`blocked_by ${a}`, `blocks ${c}`]);
        expect(rel(c)).toEqual([`blocked_by ${b}`, `related ${a}`]);
        const id = w.call(OPERATOR, "getIssue", { ...W, issue: b }).data.relations[0].id;
        expect(w.call(OPERATOR, "removeRelation", { ...W, issue: b, relation: id }).status).toBe(
            200,
        );
        expect(rel(a)).toEqual([`related ${c}`]);
    });

    it("lets only the author or an admin delete a comment", () => {
        const w = world();
        const key = w.issue("ENG", "Talk");
        const c = w.call(w.session("ben"), "addComment", { ...W, issue: key, body: "mine" });
        expect(c.status).toBe(201);
        expect(
            w.call(w.session("dee"), "deleteComment", {
                ...W,
                issue: key,
                comment: c.data.comment.id,
            }).status,
        ).toBe(403);
        expect(
            w.call(w.session("ada"), "deleteComment", {
                ...W,
                issue: key,
                comment: c.data.comment.id,
            }).status,
        ).toBe(200);
    });

    it("saves filters as views, private unless shared, and runs a view as a list", () => {
        const w = world();
        w.issue("ENG", "Bug one", { labels: ["bug"] });
        const ben = w.session("ben");
        const v = w.call(ben, "createView", {
            ...W,
            name: "Bugs",
            filters: "?team=ENG&label=bug&open=true",
        });
        expect(v.status).toBe(201);
        expect(v.data.view.filters).toBe("team=ENG&label=bug&open=true");
        expect(w.call(ben, "createView", { ...W, name: "Bad", filters: "drop=table" }).status).toBe(
            400,
        );
        expect(w.call(w.session("dee"), "listViews", W).data.views).toEqual([]);
        expect(
            w.call(w.session("cy"), "createView", {
                ...W,
                name: "Shared",
                filters: "team=ENG",
                shared: true,
            }).status,
        ).toBe(403);
        w.call(ben, "createView", { ...W, name: "Everyone", filters: "open=true", shared: true });
        expect(
            w
                .call(w.session("dee"), "listViews", W)
                .data.views.map((x: { name: string }) => x.name),
        ).toEqual(["Everyone"]);
        const filters = Object.fromEntries(new URLSearchParams(v.data.view.filters));
        expect(
            w
                .call(ben, "listIssues", { ...W, ...filters })
                .data.issues.map((i: { title: string }) => i.title),
        ).toEqual(["Bug one"]);
    });

    it("runs any change as a dry run that validates and then undoes it", () => {
        const w = world();
        const dry = w.call(OPERATOR, "createIssue", {
            ...W,
            team: "ENG",
            title: "Maybe",
            dryRun: true,
        });
        expect(dry.status).toBe(200);
        expect(dry.data).toMatchObject({ dryRun: true, result: { issue: { key: "ENG-1" } } });
        expect(w.call(OPERATOR, "listIssues", W).data.issues).toEqual([]);
        expect(w.issue("ENG", "Real")).toBe("ENG-1");
        expect(
            w.call(OPERATOR, "createIssue", { ...W, team: "NOPE", title: "x", dryRun: true })
                .status,
        ).toBe(404);
    });

    it("filters and sorts lists", () => {
        const w = world();
        w.issue("ENG", "Low one", { priority: "low" });
        w.issue("ENG", "Urgent one", { priority: "urgent", assignee: "ben" });
        w.issue("ENG", "No priority");
        w.issue("ENG", "Finished", { state: "Done" });
        const titles = (p: Record<string, unknown>) =>
            w
                .call(OPERATOR, "listIssues", { ...W, ...p })
                .data.issues.map((i: { title: string }) => i.title);
        expect(titles({ open: true })).toEqual(["Urgent one", "Low one", "No priority"]);
        expect(titles({ open: false })).toEqual(["Finished"]);
        expect(titles({ assignee: "ben" })).toEqual(["Urgent one"]);
        expect(titles({ assignee: "none", priority: "low" })).toEqual(["Low one"]);
        expect(titles({ stateType: ["done"] })).toEqual(["Finished"]);
        const page = w.call(OPERATOR, "listIssues", { ...W, limit: 2 }).data;
        expect([page.issues.length, page.hasMore]).toEqual([2, true]);
    });
});
