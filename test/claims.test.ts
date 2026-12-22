import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import type { Principal } from "../src/api.ts";
import { openApp } from "../src/app.ts";
import { Browser, OPERATOR, signIn, world } from "./helpers.ts";

const W = { workspace: "acme" };
const READY = { agentReady: true, acceptance: "- [ ] Tests pass" };

describe("claiming issues", () => {
    it("claims an agent-ready issue: assigns it, starts it, and shows it in the agent lane", () => {
        const w = world();
        const key = w.issue("ENG", "Add a health check", READY);
        const bot = w.token("bot1", ["read", "comment", "claim"]);
        const r = w.call(bot, "claimIssue", { ...W, issue: key });
        expect(r.status).toBe(200);
        expect(r.data.issue).toMatchObject({
            claimedBy: "bot1",
            assignee: "bot1",
            state: { name: "In Progress", type: "started" },
        });
        // Claiming again is harmless for the same agent.
        expect(w.call(bot, "claimIssue", { ...W, issue: key }).status).toBe(200);
        w.now.ms += 60_000;
        w.call(bot, "updateIssue", {
            ...W,
            issue: key,
            branch: "bot1/eng-1-health",
            prUrl: "https://github.com/acme/web/pull/7",
        });
        const lane = w.call(w.session("ben"), "listAgentWork", { ...W, team: "ENG" }).data.agents;
        expect(lane.find((a: { handle: string }) => a.handle === "bot1").issues).toEqual([
            {
                key,
                title: "Add a health check",
                state: { name: "In Progress", type: "started" },
                claimedAt: new Date(w.now.ms - 60_000).toISOString(),
                lastUpdate: new Date(w.now.ms).toISOString(),
                // The update renewed the claim for another 24 hours.
                claimExpiresAt: new Date(w.now.ms + 24 * 3_600_000).toISOString(),
                branch: "bot1/eng-1-health",
                pr: { url: "https://github.com/acme/web/pull/7", state: "open" },
            },
        ]);
    });

    it("refuses issues that are not agent-ready, closed, blocked or claimed by someone else", () => {
        const w = world();
        const bot1 = w.token("bot1", ["read", "claim"]);
        const bot2 = w.token("bot2", ["read", "claim"]);
        const plain = w.issue("ENG", "Not ready");
        expect(w.call(bot1, "claimIssue", { ...W, issue: plain }).data.error).toContain(
            "not marked agent-ready",
        );
        const closed = w.issue("ENG", "Closed", { ...READY, state: "Done" });
        expect(w.call(bot1, "claimIssue", { ...W, issue: closed }).data.error).toContain("closed");
        const blocker = w.issue("ENG", "Blocker");
        const blocked = w.issue("ENG", "Blocked", READY);
        w.call(OPERATOR, "addRelation", { ...W, issue: blocker, type: "blocks", other: blocked });
        const r = w.call(bot1, "claimIssue", { ...W, issue: blocked });
        expect([r.status, r.data.error]).toEqual([409, `${blocked} is blocked by ${blocker}`]);
        w.call(OPERATOR, "closeIssue", { ...W, issue: blocker });
        expect(w.call(bot1, "claimIssue", { ...W, issue: blocked }).status).toBe(200);
        const taken = w.call(bot2, "claimIssue", { ...W, issue: blocked });
        expect([taken.status, taken.data.error]).toEqual([
            409,
            `${blocked} is already claimed by bot1`,
        ]);
    });

    it("needs acceptance criteria before an issue can be agent-ready", () => {
        const w = world();
        const r = w.call(OPERATOR, "createIssue", {
            ...W,
            team: "ENG",
            title: "Vague",
            agentReady: true,
        });
        expect([r.status, r.data.error]).toEqual([
            400,
            "an agent-ready issue needs acceptance criteria",
        ]);
        const key = w.issue("ENG", "Clear", READY);
        expect(w.call(OPERATOR, "updateIssue", { ...W, issue: key, acceptance: "" }).status).toBe(
            400,
        );
    });

    it("lets the claimer change only state, branch and PR with the claim scope, and release or close it", () => {
        const w = world();
        const key = w.issue("ENG", "Do the thing", READY);
        const bot = w.token("bot1", ["read", "comment", "claim"]);
        expect(w.call(bot, "updateIssue", { ...W, issue: key, state: "In Review" }).status).toBe(
            403,
        );
        w.call(bot, "claimIssue", { ...W, issue: key });
        expect(w.call(bot, "updateIssue", { ...W, issue: key, state: "In Review" }).status).toBe(
            200,
        );
        const title = w.call(bot, "updateIssue", { ...W, issue: key, title: "Something else" });
        expect([title.status, title.data.error]).toEqual([
            403,
            "with the claim scope only, you can change state, branch and prUrl (not title)",
        ]);
        expect(
            w.call(w.token("bot2", ["read", "claim"]), "releaseIssue", { ...W, issue: key }).status,
        ).toBe(403);
        const released = w.call(bot, "releaseIssue", {
            ...W,
            issue: key,
            comment: "Needs a decision on the API first",
        }).data.issue;
        expect(released).toMatchObject({
            claimedBy: null,
            assignee: null,
            state: { name: "Todo" },
        });
        w.call(bot, "claimIssue", { ...W, issue: key });
        const closed = w.call(bot, "closeIssue", { ...W, issue: key, comment: "Done in PR 9" });
        expect(closed.data.issue.state).toEqual({ name: "Done", type: "done" });
        expect(
            w
                .call(w.session("ada"), "getIssue", { ...W, issue: key })
                .data.comments.map((c: { agent: boolean }) => c.agent),
        ).toEqual([true, true]);
    });

    it("releases a claim whose agent stopped updating it, and shows it as stale", async () => {
        const w = world();
        const HOUR = 3_600_000;
        const key = w.issue("ENG", "Long job", READY);
        const bot1 = w.token("bot1", ["read", "comment", "claim"]);
        const claimed = w.call(bot1, "claimIssue", { ...W, issue: key }).data.issue;
        expect(claimed.claimExpiresAt).toBe(new Date(w.now.ms + 24 * HOUR).toISOString());
        // A comment 20 hours in renews the lease, so the claim outlives its first 24 hours.
        w.now.ms += 20 * HOUR;
        w.call(bot1, "addComment", { ...W, issue: key, body: "Still on it" });
        w.now.ms += 20 * HOUR;
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: key }).data.issue.claimedBy).toBe(
            "bot1",
        );
        // Then nothing for more than 24 hours: the next call releases it.
        w.now.ms += 5 * HOUR;
        const d = w.call(OPERATOR, "getIssue", { ...W, issue: key }).data;
        expect(d.issue).toMatchObject({
            claimedBy: null,
            assignee: null,
            staleClaim: "bot1",
            claimExpiresAt: null,
            state: { name: "Todo" },
        });
        expect(d.history.at(-2)).toMatchObject({
            actor: "lease",
            kind: "released",
            detail: { from: "bot1", stale: true },
        });
        const b = new Browser(w.app);
        await signIn(b, w, "ben");
        await b.get("/acme/team/ENG/board");
        expect(b.lastHtml).toContain("stale claim by @bot1");
        // Another agent can take it, which clears the mark.
        const taken = w.call(w.token("bot2", ["read", "claim"]), "claimIssue", { ...W, issue: key })
            .data.issue;
        expect([taken.claimedBy, taken.staleClaim]).toEqual(["bot2", null]);
    });

    it("lets a team set how long claims last, or keep them", () => {
        const w = world();
        const key = w.issue("ENG", "Keep it", READY);
        expect(
            w.call(OPERATOR, "updateTeam", { ...W, team: "ENG", claimHours: 0 }).data.team
                .claimHours,
        ).toBe(0);
        const bot = w.token("bot1", ["read", "claim"]);
        expect(
            w.call(bot, "claimIssue", { ...W, issue: key }).data.issue.claimExpiresAt,
        ).toBeNull();
        w.now.ms += 1000 * 3_600_000;
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: key }).data.issue.claimedBy).toBe(
            "bot1",
        );
        w.call(OPERATOR, "updateTeam", { ...W, team: "ENG", claimHours: 2 });
        w.now.ms += 61_000;
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: key }).data.issue.staleClaim).toBe(
            "bot1",
        );
        expect(w.call(OPERATOR, "updateTeam", { ...W, team: "ENG", claimHours: 721 }).status).toBe(
            400,
        );
    });

    it("needs the comment scope for a comment sent with a release or a close", () => {
        const w = world();
        const key = w.issue("ENG", "Quiet work", READY);
        const bot = w.token("bot1", ["read", "claim"]);
        w.call(bot, "claimIssue", { ...W, issue: key });
        expect(w.call(bot, "addComment", { ...W, issue: key, body: "hi" }).status).toBe(403);
        expect(w.call(bot, "closeIssue", { ...W, issue: key, comment: "hi" }).data.error).toBe(
            "this token does not have the comment scope",
        );
        expect(w.call(bot, "releaseIssue", { ...W, issue: key, comment: "hi" }).status).toBe(403);
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: key }).data).toMatchObject({
            comments: [],
            issue: { claimedBy: "bot1" },
        });
        expect(w.call(bot, "releaseIssue", { ...W, issue: key }).status).toBe(200);
    });

    it("never lets the operator claim, since claims belong to someone", () => {
        const w = world();
        const key = w.issue("ENG", "x", READY);
        expect(w.call(OPERATOR, "claimIssue", { ...W, issue: key }).status).toBe(400);
    });

    it("gives each issue to exactly one of many agents racing in separate threads", async () => {
        const dir = mkdtempSync(join(tmpdir(), "issuefold-claims-"));
        const path = join(dir, "race.db");
        const app = openApp({ dbPath: path, baseUrl: "https://issues.example.com" });
        const op = (name: string, params: Record<string, unknown>) => {
            const r = app.api.call(OPERATOR, "local", name, { ...W, ...params });
            if (r.status >= 400) throw new Error(JSON.stringify(r.data));
            return r.data as Record<string, unknown>;
        };
        app.api.call(OPERATOR, "local", "createWorkspace", {
            slug: "acme",
            name: "Acme",
            adminEmail: "ada@example.com",
        });
        op("createTeam", { key: "ENG", name: "Engineering" });
        const issues = Array.from(
            { length: 6 },
            (_, i) =>
                (
                    op("createIssue", { team: "ENG", title: `Task ${i}`, ...READY }).issue as {
                        key: string;
                    }
                ).key,
        );
        const agents = 8;
        const principals: Principal[] = [];
        for (let n = 0; n < agents; n++) {
            op("createAgent", { handle: `racer${n}`, name: `Racer ${n}` });
            const { token } = op("createToken", {
                user: `racer${n}`,
                label: "race",
                scopes: ["read", "claim"],
            }) as { token: string };
            const t = app.ctx.auth.apiToken(token);
            if (t === null) throw new Error("no token");
            principals.push({
                kind: "user",
                userId: t.userId,
                workspaceId: 1,
                via: "token",
                tokenId: t.id,
                scopes: t.scopes,
                teams: t.teams,
            });
        }
        app.db.close();
        const gate = new SharedArrayBuffer(4);
        const ready: Promise<void>[] = [];
        const done: Promise<{ issue: string; status: number }[]>[] = [];
        for (let n = 0; n < agents; n++) {
            // Each agent tries the issues in a different order, so they collide everywhere.
            const order = issues.map((_, i) => issues[(i + n) % issues.length] as string);
            const worker = new Worker(new URL("./claim-worker.ts", import.meta.url), {
                workerData: { path, gate, principal: principals[n], issues: order },
            });
            let markReady: () => void = () => {};
            ready.push(
                new Promise((r) => {
                    markReady = r;
                }),
            );
            done.push(
                new Promise((resolve, reject) => {
                    worker.on(
                        "message",
                        (m: { ready?: boolean; results?: { issue: string; status: number }[] }) => {
                            if (m.ready) markReady();
                            if (m.results) resolve(m.results);
                        },
                    );
                    worker.on("error", reject);
                }),
            );
        }
        await Promise.all(ready);
        Atomics.store(new Int32Array(gate), 0, 1);
        Atomics.notify(new Int32Array(gate), 0);
        const results = (await Promise.all(done)).flat();
        expect(results.every((r) => r.status === 200 || r.status === 409)).toBe(true);
        for (const key of issues)
            expect(results.filter((r) => r.issue === key && r.status === 200)).toHaveLength(1);
        const check = openApp({ dbPath: path, baseUrl: "https://issues.example.com" });
        const claimed = check.db.all<{ claimed_by: number | null }>(
            "SELECT claimed_by FROM issues",
        );
        expect(claimed.every((r) => r.claimed_by !== null)).toBe(true);
        check.db.close();
    }, 30_000);
});
