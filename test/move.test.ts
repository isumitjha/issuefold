import { describe, expect, it } from "vitest";
import type { TeamRow } from "../src/core/context.ts";
import { insertImported } from "../src/importer/common.ts";
import { Browser, OPERATOR, signIn, world } from "./helpers.ts";

const W = { workspace: "acme" };

/** The usual world, plus a public team WEB whose first issue is WEB-1. */
function withWeb() {
    const w = world();
    w.call(OPERATOR, "createTeam", { ...W, key: "WEB", name: "Web" });
    w.issue("WEB", "Already here");
    return w;
}

const history = (w: ReturnType<typeof world>, who: Parameters<typeof w.call>[0], key: string) =>
    w.call(who, "getIssue", { ...W, issue: key }).data.history as {
        kind: string;
        detail: Record<string, unknown>;
    }[];

describe("moving an issue to another team", () => {
    it("gives it the new team's next key, keeps everything else, and its old key still finds it", () => {
        const w = withWeb();
        const ben = w.session("ben");
        const key = w.issue("ENG", "Fix the header", {
            priority: "high",
            labels: ["bug"],
            state: "In Progress",
        });
        const other = w.issue("ENG", "Related work");
        w.call(ben, "addRelation", { ...W, issue: key, type: "blocks", other });
        w.call(ben, "addComment", { ...W, issue: key, body: "Started on it" });
        const moved = w.call(ben, "moveIssue", { ...W, issue: key, team: "WEB" });
        expect(moved.status, JSON.stringify(moved.data)).toBe(200);
        expect(moved.data.issue).toMatchObject({
            key: "WEB-2",
            team: "WEB",
            title: "Fix the header",
            priority: "high",
            labels: ["bug"],
            state: { name: "In Progress", type: "started" },
        });
        const d = w.call(ben, "getIssue", { ...W, issue: "eng-1" }).data;
        expect(d.issue.key).toBe("WEB-2");
        expect(d.comments).toHaveLength(1);
        expect(d.relations.map((r: { issue: { key: string } }) => r.issue.key)).toEqual([other]);
        expect(d.history.filter((h: { kind: string }) => h.kind === "state")).toEqual([
            expect.objectContaining({ detail: { from: "Todo", to: "In Progress" } }),
        ]);
        expect(d.history.at(-1)).toMatchObject({
            actor: "ben",
            kind: "moved",
            detail: { from: "ENG-1", to: "WEB-2" },
        });
        // The old number is never given out again, and the other issue shows the new key.
        expect(w.issue("ENG", "Next")).toBe("ENG-3");
        expect(w.call(ben, "getIssue", { ...W, issue: other }).data.relations[0].issue.key).toBe(
            "WEB-2",
        );
        const audit = w.call(OPERATOR, "listAudit", W).data.entries[0];
        expect(audit).toMatchObject({
            action: "issue.move",
            target: "ENG-1",
            detail: { to: "WEB-2" },
        });
        // Moving it again keeps every old key working.
        w.call(ben, "moveIssue", { ...W, issue: "ENG-1", team: "ENG" });
        expect(w.call(ben, "getIssue", { ...W, issue: "WEB-2" }).data.issue.key).toBe("ENG-4");
        expect(w.call(ben, "moveIssue", { ...W, issue: "ENG-4", team: "eng" }).status).toBe(400);
    });

    it("takes the state of the same name, else the same type, or the one asked for", () => {
        const w = withWeb();
        w.call(OPERATOR, "updateState", { ...W, team: "WEB", state: "In Progress", name: "Doing" });
        const started = w.issue("ENG", "Started", { state: "In Progress" });
        const before = w.call(OPERATOR, "getIssue", { ...W, issue: started }).data.issue;
        const r = w.call(OPERATOR, "moveIssue", { ...W, issue: started, team: "WEB" });
        expect(r.data.issue.state).toEqual({ name: "Doing", type: "started" });
        expect(r.data.issue.startedAt).toBe(before.startedAt);
        expect(history(w, OPERATOR, r.data.issue.key).at(-1)).toMatchObject({
            kind: "state",
            detail: { from: "In Progress", to: "Doing" },
        });
        const asked = w.call(OPERATOR, "moveIssue", {
            ...W,
            issue: w.issue("ENG", "Asked"),
            team: "WEB",
            state: "Done",
        }).data.issue;
        expect(asked.state.name).toBe("Done");
        expect(asked.completedAt).not.toBeNull();
        const wrong = w.issue("ENG", "Wrong state");
        expect(
            w.call(OPERATOR, "moveIssue", { ...W, issue: wrong, team: "WEB", state: "Nope" })
                .status,
        ).toBe(400);
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: wrong }).data.issue.team).toBe("ENG");
    });

    it("takes it out of its cycle and unassigns someone who can't work in the new team", () => {
        const w = world();
        w.call(OPERATOR, "updateTeam", { ...W, team: "ENG", cycleWeeks: 1 });
        const key = w.issue("ENG", "Planned", { cycle: "current", assignee: "ben" });
        const r = w.call(w.session("ada"), "moveIssue", { ...W, issue: key, team: "SEC" });
        expect(r.data.issue).toMatchObject({ team: "SEC", cycle: null, assignee: null });
        expect(
            history(w, OPERATOR, r.data.issue.key)
                .slice(-3)
                .map((h) => h.kind),
        ).toEqual(["moved", "cycle", "assignee"]);
        const dee = w.issue("ENG", "For dee", { assignee: "dee" });
        expect(
            w.call(OPERATOR, "moveIssue", { ...W, issue: dee, team: "SEC" }).data.issue.assignee,
        ).toBe("dee");
    });

    it("needs write access, refuses claimed issues and runs as a dry run on request", () => {
        const w = withWeb();
        const key = w.issue("ENG", "Agent work", { agentReady: true, acceptance: "- [ ] done" });
        expect(w.call(w.session("cy"), "moveIssue", { ...W, issue: key, team: "WEB" }).status).toBe(
            403,
        );
        const bot = w.token("bot1", ["read", "claim"]);
        w.call(bot, "claimIssue", { ...W, issue: key });
        const claimed = w.call(OPERATOR, "moveIssue", { ...W, issue: key, team: "WEB" });
        expect(claimed.status).toBe(409);
        expect(claimed.data.error).toContain("release the claim first");
        w.call(bot, "releaseIssue", { ...W, issue: key });
        const dry = w.call(OPERATOR, "moveIssue", { ...W, issue: key, team: "WEB", dryRun: true });
        expect(dry.data).toMatchObject({ dryRun: true, result: { issue: { key: "WEB-2" } } });
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: key }).data.issue.key).toBe(key);
        expect(w.issue("WEB", "Next")).toBe("WEB-2");
    });

    it("keeps private teams private: their keys never show to people outside them", () => {
        const w = withWeb();
        const ben = w.session("ben");
        const dee = w.session("dee");
        // Teams the caller can't see look missing, also through a token limited to one team.
        const pub = w.issue("ENG", "Public");
        expect(w.call(ben, "moveIssue", { ...W, issue: pub, team: "SEC" }).status).toBe(404);
        const limited = w.token("ben", ["read", "write"], ["ENG"]);
        expect(w.call(limited, "moveIssue", { ...W, issue: pub, team: "WEB" }).status).toBe(404);
        // A private issue named in a public issue's history, then moved out of the team.
        const secret = w.issue("SEC", "Was private");
        w.call(dee, "addRelation", { ...W, issue: pub, type: "related", other: secret });
        const moved = w.call(dee, "moveIssue", { ...W, issue: secret, team: "WEB" }).data.issue;
        expect(moved.key).toBe("WEB-2");
        expect(w.call(ben, "getIssue", { ...W, issue: secret }).status).toBe(404);
        expect(w.call(dee, "getIssue", { ...W, issue: secret }).data.issue.key).toBe("WEB-2");
        expect(history(w, ben, "WEB-2").find((h) => h.kind === "moved")?.detail).toEqual({
            from: "another team",
            to: "WEB-2",
        });
        expect(history(w, ben, pub).find((h) => h.kind === "relation")?.detail.issue).toBe(
            "a hidden issue",
        );
        expect(
            JSON.stringify(w.call(ben, "getIssue", { ...W, issue: "WEB-2" }).data),
        ).not.toContain("SEC-");
        // Moved into a private team, it is gone for everyone outside it, under either key.
        w.call(dee, "moveIssue", { ...W, issue: pub, team: "SEC" });
        expect(w.call(ben, "getIssue", { ...W, issue: pub }).status).toBe(404);
        expect(w.call(ben, "listIssues", { ...W, q: "Public" }).data.issues).toEqual([]);
    });

    it("treats an old key's number as taken when importing", () => {
        const w = withWeb();
        const key = w.issue("ENG", "Moves away");
        w.call(OPERATOR, "moveIssue", { ...W, issue: key, team: "WEB" });
        const eng = w.app.db.get<TeamRow>("SELECT * FROM teams WHERE key = 'ENG'") as TeamRow;
        const state = w.app.db.get<{ id: number }>(
            "SELECT id FROM states WHERE team_id = $t AND name = 'Todo'",
            { t: eng.id },
        ) as { id: number };
        const row = insertImported(w.app.ctx, eng, 1, {
            title: "Imported",
            stateId: state.id,
            createdAt: 0,
            updatedAt: 0,
        });
        expect(row.number).toBe(2);
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: key }).data.issue.key).toBe("WEB-2");
    });

    it("moves from the issue page, and old addresses lead to the new one", async () => {
        const w = withWeb();
        const key = w.issue("ENG", "From the page");
        const b = new Browser(w.app);
        await signIn(b, w, "ben");
        await b.get(`/acme/issue/${key}`);
        expect(b.lastHtml).toContain('value="moveIssue"');
        expect(b.lastHtml).toContain("Web (WEB)");
        const res = await b.act("moveIssue", { issue: key, team: "WEB" }, `/acme/issue/${key}`);
        expect(res.status).toBe(303);
        expect(res.headers.get("location")).toBe("/acme/issue/WEB-2");
        const old = await b.get(`/acme/issue/${key}`);
        expect(old.status).toBe(303);
        expect(old.headers.get("location")).toBe("/acme/issue/WEB-2");
        await b.get("/acme/issue/WEB-2");
        expect(b.lastHtml).toContain("moved it from ENG-1 to WEB-2");
    });
});
