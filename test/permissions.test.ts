import { describe, expect, it } from "vitest";
import { ANON, Browser, OPERATOR, world } from "./helpers.ts";

const W = { workspace: "acme" };
const READY = { agentReady: true, acceptance: "- [ ] done" };

describe("roles and token scopes", () => {
    it("holds each token to its scopes, and never above its user's role", () => {
        const w = world();
        const key = w.issue("ENG", "Scoped");
        const reader = w.token("bot1", ["read"]);
        expect(w.call(reader, "getIssue", { ...W, issue: key }).status).toBe(200);
        expect(w.call(reader, "addComment", { ...W, issue: key, body: "hi" }).data.error).toBe(
            "this token does not have the comment scope",
        );
        expect(w.call(reader, "createIssue", { ...W, team: "ENG", title: "x" }).status).toBe(403);
        expect(w.call(reader, "updateIssue", { ...W, issue: key, title: "x" }).status).toBe(403);
        const writer = w.token("bot1", ["read", "write"]);
        expect(
            w.call(writer, "createIssue", { ...W, team: "ENG", title: "Agent made" }).status,
        ).toBe(201);
        expect(w.call(writer, "createTeam", { ...W, key: "OPS", name: "Ops" }).status).toBe(403);
        // A viewer's own token can't do more than the viewer can, whatever it says.
        const viewerToken = w.call(OPERATOR, "createToken", {
            ...W,
            user: "cy",
            label: "t",
            scopes: ["write"],
        });
        expect(viewerToken.status).toBe(403);
        const cy = w.token("cy", ["read", "comment"]);
        expect(w.call(cy, "addComment", { ...W, issue: key, body: "looks good" }).status).toBe(201);
        expect(
            w.call(w.session("cy"), "updateIssue", { ...W, issue: key, priority: "high" }).status,
        ).toBe(403);
    });

    it("never gives an agent the admin scope or an admin role", () => {
        const w = world();
        expect(
            w.call(OPERATOR, "createToken", { ...W, user: "bot1", label: "x", scopes: ["admin"] })
                .status,
        ).toBe(403);
        expect(
            w.call(OPERATOR, "updateMember", { ...W, user: "bot1", role: "admin" }).data.error,
        ).toBe("agents can't be admins");
        expect(
            w.call(OPERATOR, "createToken", { ...W, user: "bot1", label: "x", scopes: ["root"] })
                .status,
        ).toBe(400);
    });

    it("lets admins mint tokens for agents only, never for other people, and never through a token", () => {
        const w = world();
        const ada = w.session("ada");
        expect(
            w.call(ada, "createToken", {
                ...W,
                user: "bot1",
                label: "ci",
                scopes: ["read", "claim"],
            }).status,
        ).toBe(201);
        const forBen = w.call(ada, "createToken", {
            ...W,
            user: "ben",
            label: "x",
            scopes: ["read"],
        });
        expect([forBen.status, forBen.data.error]).toEqual([
            403,
            "tokens for people are made by themselves",
        ]);
        expect(
            w.call(w.session("ben"), "createToken", {
                ...W,
                user: "bot1",
                label: "x",
                scopes: ["read"],
            }).status,
        ).toBe(403);
        expect(
            w.call(w.session("ben"), "createToken", {
                ...W,
                label: "laptop",
                scopes: ["read", "write"],
            }).status,
        ).toBe(201);
        const adminToken = w.token("ada", ["read", "admin"]);
        const attempts: [string, Record<string, unknown>][] = [
            ["createToken", { label: "x", scopes: ["read"] }],
            ["listTokens", {}],
            ["invitePerson", { email: "e@example.com", name: "E" }],
            ["resetPassword", { user: "ben" }],
            ["linkRepo", { fullName: "acme/web" }],
            ["updateProfile", { name: "Ada" }],
        ];
        for (const [op, params] of attempts) {
            const r = w.call(adminToken, op, { ...W, ...params });
            expect([op, r.status]).toEqual([op, 403]);
        }
        // An admin token still does admin work that hands out nothing.
        expect(w.call(adminToken, "createTeam", { ...W, key: "OPS", name: "Ops" }).status).toBe(
            201,
        );
    });

    it("lets people revoke their own tokens, and admins any", () => {
        const w = world();
        const ben = w.session("ben");
        const t = w.call(ben, "createToken", { ...W, label: "laptop", scopes: ["read"] }).data;
        expect(w.call(w.session("dee"), "revokeToken", { ...W, token: t.id }).status).toBe(404);
        expect(w.call(ben, "listTokens", W).data.tokens.map((x: { id: number }) => x.id)).toEqual([
            t.id,
        ]);
        expect(w.call(ben, "revokeToken", { ...W, token: t.id }).status).toBe(200);
        expect(w.app.ctx.auth.apiToken(t.token)).toBeNull();
    });

    it("stops tokens and sessions of disabled members, expired tokens, and tokens of another workspace", () => {
        const w = world();
        const bot = w.token("bot1", ["read"]);
        w.call(OPERATOR, "updateMember", { ...W, user: "bot1", disabled: true });
        expect(w.app.ctx.auth.apiToken(bot.token)).toBeNull();
        expect(w.call(bot, "listTeams", W).status).toBe(401);
        const sessionToken = w.app.ctx.auth.createSession(w.user("ben").id);
        w.call(OPERATOR, "updateMember", { ...W, user: "ben", disabled: true });
        expect(w.app.ctx.auth.sessionUser(sessionToken)).toBeNull();
        const t = w.call(OPERATOR, "createToken", {
            ...W,
            user: "dee",
            label: "short",
            scopes: ["read"],
            expiresInDays: 1,
        }).data;
        w.now.ms += 2 * 86_400_000;
        expect(w.app.ctx.auth.apiToken(t.token)).toBeNull();
        w.call(OPERATOR, "createWorkspace", {
            slug: "other",
            name: "Other",
            adminEmail: "o@example.com",
        });
        const dee = w.token("dee", ["read"]);
        // Another workspace looks the same as one that does not exist.
        const other = w.call(dee, "listTeams", { workspace: "other" });
        expect([other.status, other.data.error]).toEqual([404, "no such workspace"]);
        expect(w.call(dee, "listTeams", { workspace: "nope" }).status).toBe(404);
        expect(w.call(ANON, "listTeams", W).status).toBe(401);
        expect(w.call(ANON, "listTeams", { workspace: "nope" }).status).toBe(401);
    });

    it("shows email addresses only to admins and to each person themselves", () => {
        const w = world();
        const emails = (who: string) =>
            Object.fromEntries(
                w
                    .call(w.session(who), "listMembers", W)
                    .data.members.map((m: { handle: string; email: string | null }) => [
                        m.handle,
                        m.email,
                    ]),
            );
        expect(emails("ben")).toMatchObject({
            ben: "ben@example.com",
            ada: null,
            dee: null,
            bot1: null,
        });
        expect(emails("ada")).toMatchObject({
            ben: "ben@example.com",
            ada: "ada@example.com",
            dee: "dee@example.com",
        });
        expect(
            JSON.stringify(w.call(w.token("bot1", ["read"]), "listMembers", W).data),
        ).not.toContain("@example.com");
    });

    it("keeps the last admin", () => {
        const w = world();
        expect(w.call(OPERATOR, "updateMember", { ...W, user: "ada", role: "member" }).status).toBe(
            409,
        );
        expect(w.call(OPERATOR, "updateMember", { ...W, user: "ada", disabled: true }).status).toBe(
            409,
        );
        w.call(OPERATOR, "updateMember", { ...W, user: "ben", role: "admin" });
        expect(w.call(OPERATOR, "updateMember", { ...W, user: "ada", role: "member" }).status).toBe(
            200,
        );
    });

    it("records security events in the audit log, readable by admins only", () => {
        const w = world();
        w.call(w.session("ada"), "createToken", {
            ...W,
            user: "bot1",
            label: "ci",
            scopes: ["read"],
        });
        const entries = w.call(w.session("ada"), "listAudit", W).data.entries;
        expect(entries[0]).toMatchObject({ actor: "ada", action: "token.create", target: "bot1" });
        expect(entries.map((e: { action: string }) => e.action)).toEqual(
            expect.arrayContaining([
                "workspace.create",
                "member.invite",
                "agent.create",
                "team.create",
            ]),
        );
        expect(w.call(w.session("ben"), "listAudit", W).status).toBe(403);
    });
});

describe("private teams", () => {
    it("look missing to people outside them, in every answer", () => {
        const w = world();
        const secret = w.issue("SEC", "Rotate the signing keys", {
            description: "the vault password",
            ...READY,
        });
        const pub = w.issue("ENG", "Public work");
        w.call(OPERATOR, "addRelation", { ...W, issue: secret, type: "blocks", other: pub });
        w.call(OPERATOR, "updateIssue", { ...W, issue: pub, ...READY });
        w.call(w.token("bot2", ["read", "claim"]), "claimIssue", { ...W, issue: secret });
        const ben = w.session("ben");
        expect(w.call(ben, "getIssue", { ...W, issue: secret }).status).toBe(404);
        expect(w.call(ben, "listTeams", W).data.teams.map((t: { key: string }) => t.key)).toEqual([
            "ENG",
        ]);
        expect(
            w.call(ben, "getWorkspace", W).data.teams.map((t: { key: string }) => t.key),
        ).toEqual(["ENG"]);
        expect(w.call(ben, "listIssues", W).data.issues.map((i: { key: string }) => i.key)).toEqual(
            [pub],
        );
        expect(w.call(ben, "listIssues", { ...W, team: "SEC" }).status).toBe(404);
        expect(w.call(ben, "searchIssues", { ...W, q: "vault" }).data.results).toEqual([]);
        expect(w.call(ben, "searchIssues", { ...W, q: secret }).data.results).toEqual([]);
        expect(w.call(ben, "getIssue", { ...W, issue: pub }).data.relations).toEqual([]);
        expect(
            w
                .call(ben, "listAgentWork", W)
                .data.agents.find((a: { handle: string }) => a.handle === "bot2").issues,
        ).toEqual([]);
        expect(w.call(ben, "listCycles", { ...W, team: "SEC" }).status).toBe(404);
        expect(w.call(ben, "addComment", { ...W, issue: secret, body: "x" }).status).toBe(404);
        expect(
            w.call(ben, "addRelation", { ...W, issue: pub, type: "related", other: secret }).status,
        ).toBe(404);
        expect(w.call(ben, "createIssue", { ...W, team: "SEC", title: "x" }).status).toBe(404);
        expect(w.call(ben, "updateIssue", { ...W, issue: pub, parent: secret }).status).toBe(404);
        // Claiming the public issue says it is blocked, without naming the hidden blocker.
        expect(
            w.call(w.token("bot1", ["read", "claim"]), "claimIssue", { ...W, issue: pub }).data
                .error,
        ).toBe(`${pub} is blocked by a hidden issue`);
        // Members of the team and admins see it.
        expect(w.call(w.session("dee"), "getIssue", { ...W, issue: secret }).status).toBe(200);
        expect(w.call(w.session("ada"), "getIssue", { ...W, issue: secret }).status).toBe(200);
    });

    it("can't lose a relation to a hidden issue to someone guessing its ID", () => {
        const w = world();
        const secret = w.issue("SEC", "Hidden blocker");
        const pub = w.issue("ENG", "Public work", READY);
        w.call(OPERATOR, "addRelation", { ...W, issue: secret, type: "blocks", other: pub });
        const bot = w.token("bot1", ["read", "write", "claim"]);
        const answers = [1, 2, 3, 99].map((relation) => {
            const r = w.call(bot, "removeRelation", { ...W, issue: pub, relation });
            return JSON.stringify([r.status, r.data.error]);
        });
        // The real relation (ID 1) answers exactly like IDs that don't exist.
        expect(new Set(answers)).toEqual(
            new Set([JSON.stringify([404, "no such relation on this issue"])]),
        );
        expect(w.call(bot, "claimIssue", { ...W, issue: pub }).data.error).toBe(
            `${pub} is blocked by a hidden issue`,
        );
        // Someone who sees both issues can remove it.
        expect(
            w.call(w.session("dee"), "removeRelation", { ...W, issue: pub, relation: 1 }).status,
        ).toBe(200);
    });

    it("leave no trace of their keys in the history of public issues or in shared views", () => {
        const w = world();
        const secret = w.issue("SEC", "Hidden");
        const pub = w.issue("ENG", "Public");
        const dee = w.session("dee");
        w.call(dee, "addRelation", { ...W, issue: pub, type: "related", other: secret });
        w.call(dee, "updateIssue", { ...W, issue: pub, parent: secret });
        w.call(dee, "createView", {
            ...W,
            name: "Security queue",
            filters: "team=SEC",
            shared: true,
        });
        w.call(dee, "createView", {
            ...W,
            name: "Everything open",
            filters: "open=true",
            shared: true,
        });
        w.call(dee, "createView", {
            ...W,
            name: "Two teams",
            filters: "team=ENG&team=SEC",
            shared: true,
        });
        w.call(dee, "createView", {
            ...W,
            name: "Under a secret",
            filters: `parent=${secret}`,
            shared: true,
        });
        const ben = w.session("ben");
        const history = JSON.stringify(w.call(ben, "getIssue", { ...W, issue: pub }).data.history);
        expect(history).not.toContain(secret);
        expect(history).toContain("a hidden issue");
        expect(
            JSON.stringify(w.call(dee, "getIssue", { ...W, issue: pub }).data.history),
        ).toContain(secret);
        expect(w.call(ben, "listViews", W).data.views.map((x: { name: string }) => x.name)).toEqual(
            ["Everything open"],
        );
        expect(w.call(dee, "listViews", W).data.views).toHaveLength(4);
    });

    it("can't be reached by assigning someone outside them, or by a token limited to other teams", () => {
        const w = world();
        const secret = w.issue("SEC", "Hidden");
        expect(
            w.call(w.session("dee"), "updateIssue", { ...W, issue: secret, assignee: "ben" }).data
                .error,
        ).toBe("ben is not in the private team SEC");
        const limited = w.token("dee", ["read", "write"], ["ENG"]);
        expect(w.call(limited, "getIssue", { ...W, issue: secret }).status).toBe(404);
        expect(
            w.call(limited, "listTeams", W).data.teams.map((t: { key: string }) => t.key),
        ).toEqual(["ENG"]);
        // A token can't be limited to a team its user can't see.
        expect(
            w.call(OPERATOR, "createToken", {
                ...W,
                user: "bot1",
                label: "x",
                scopes: ["read"],
                teams: ["SEC"],
            }).status,
        ).toBe(404);
        // Leaving the team closes it to a token that named it.
        const bot2 = w.token("bot2", ["read"], ["SEC"]);
        expect(w.call(bot2, "getIssue", { ...W, issue: secret }).status).toBe(200);
        w.call(OPERATOR, "removeTeamMember", { ...W, team: "SEC", user: "bot2" });
        expect(w.call(bot2, "getIssue", { ...W, issue: secret }).status).toBe(404);
    });

    it("stay hidden in pages too", async () => {
        const w = world();
        const secret = w.issue("SEC", "Hidden page");
        const b = new Browser(w.app);
        const { signIn } = await import("./helpers.ts");
        await signIn(b, w, "ben");
        expect((await b.get(`/acme/issue/${secret}`)).status).toBe(404);
        expect((await b.get("/acme/team/SEC")).status).toBe(404);
        await b.get("/acme");
        expect(b.lastHtml).not.toContain("Security");
        await b.get("/acme/search?q=hidden");
        expect(b.lastHtml).not.toContain("Hidden page");
    });
});
