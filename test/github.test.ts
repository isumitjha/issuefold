import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { mentionedKeys, sign, verifySignature } from "../src/core/github.ts";
import { Browser, OPERATOR, type World, world } from "./helpers.ts";

const W = { workspace: "acme" };
const fixture = (name: string) =>
    readFileSync(new URL(`./fixtures/github-webhooks/${name}.json`, import.meta.url), "utf8");

let delivery = 0;

/** Sends a webhook the way GitHub does: the raw body, signed, with its event and delivery ID. */
async function deliver(
    w: World,
    repo: number,
    event: string,
    body: string,
    secret: string | null,
    id = `d-${++delivery}`,
) {
    const headers: Record<string, string> = {
        "content-type": "application/json",
        "x-github-event": event,
        "x-github-delivery": id,
        "user-agent": "GitHub-Hookshot/abc123",
    };
    if (secret !== null) headers["x-hub-signature-256"] = sign(secret, body);
    const res = await new Browser(w.app, "140.82.115.1").request(`/hooks/github/${repo}`, {
        method: "POST",
        headers,
        body,
    });
    return {
        status: res.status,
        data: (await res.json()) as { message: string; linked?: number; moved?: number },
    };
}

function setup(teams: string[] | null = ["ENG"]) {
    const w = world();
    w.issue("ENG", "Rate limits on sign-in");
    w.issue("ENG", "Audit sign-in", { state: "In Review" });
    w.issue("ENG", "Dark mode");
    w.issue("SEC", "Private thing");
    const r = w.call(w.session("ada"), "linkRepo", {
        ...W,
        fullName: "acme/web",
        ...(teams ? { teams } : {}),
    });
    expect(r.status).toBe(201);
    expect(r.data.repo.webhookUrl).toBe(
        `https://issues.example.com/hooks/github/${r.data.repo.id}`,
    );
    return { w, repo: r.data.repo.id as number, secret: r.data.secret as string };
}

const state = (w: World, key: string) =>
    w.call(OPERATOR, "getIssue", { ...W, issue: key }).data.issue.state.name;

describe("GitHub webhook signatures", () => {
    it("checks HMAC-SHA256 in constant time and refuses anything else", () => {
        const body = '{"a":1}';
        expect(verifySignature("s3cret", body, sign("s3cret", body))).toBe(true);
        expect(verifySignature("s3cret", body, sign("other", body))).toBe(false);
        expect(verifySignature("s3cret", `${body} `, sign("s3cret", body))).toBe(false);
        expect(verifySignature("s3cret", body, null)).toBe(false);
        expect(verifySignature("s3cret", body, "sha1=abc")).toBe(false);
        expect(verifySignature("", body, sign("", body))).toBe(false);
    });

    it("refuses forged, unsigned, misdirected and replayed deliveries before doing anything", async () => {
        const { w, repo, secret } = setup();
        const body = fixture("pull_request.opened");
        expect((await deliver(w, repo, "pull_request", body, "guessed-secret")).status).toBe(401);
        expect((await deliver(w, repo, "pull_request", body, null)).status).toBe(401);
        expect(state(w, "ENG-1")).toBe("Todo");
        expect((await deliver(w, 999, "ping", fixture("ping"), secret)).status).toBe(404);
        // Signed with the right secret but about another repository: refused.
        const other = body.replaceAll('"full_name": "acme/web"', '"full_name": "evil/web"');
        expect((await deliver(w, repo, "pull_request", other, secret)).status).toBe(400);
        const audit = w.call(w.session("ada"), "listAudit", W).data.entries;
        expect(
            audit.filter((e: { action: string }) => e.action === "github.bad_signature"),
        ).toHaveLength(2);
        expect(await deliver(w, repo, "ping", fixture("ping"), secret)).toMatchObject({
            status: 200,
            data: { message: "pong" },
        });
        const get = await new Browser(w.app).request(`/hooks/github/${repo}`);
        expect(get.status).toBe(405);
    });
});

describe("GitHub sync", () => {
    it("links a pull request to the issues it mentions and starts the ones not started", async () => {
        const { w, repo, secret } = setup();
        const r = await deliver(
            w,
            repo,
            "pull_request",
            fixture("pull_request.opened"),
            secret,
            "same-id",
        );
        expect(r.status).toBe(200);
        // The answer goes back to GitHub, so it counts issues without naming them.
        expect(r.data).toEqual({ status: 200, message: "ok", linked: 2, moved: 1 });
        expect(state(w, "ENG-1")).toBe("In Progress");
        expect(state(w, "ENG-2")).toBe("In Review");
        const d = w.call(OPERATOR, "getIssue", { ...W, issue: "ENG-1" }).data;
        expect(d.links).toEqual([
            {
                kind: "pr",
                repo: "acme/web",
                ref: "42",
                title: "Add rate limits to sign-in (ENG-1)",
                url: "https://github.com/acme/web/pull/42",
                state: "open",
                author: "octo-dev",
                updatedAt: expect.any(String),
            },
        ]);
        expect(d.history.at(-1)).toMatchObject({
            actor: "github",
            kind: "state",
            detail: { from: "Todo", to: "In Progress" },
        });
        // The private team is not linked to this repository: its issue is untouched.
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: "SEC-1" }).data.links).toEqual([]);
        // GitHub retrying the same delivery changes nothing.
        w.call(OPERATOR, "updateIssue", { ...W, issue: "ENG-1", state: "Todo" });
        expect(
            (
                await deliver(
                    w,
                    repo,
                    "pull_request",
                    fixture("pull_request.opened"),
                    secret,
                    "same-id",
                )
            ).data.message,
        ).toBe("already handled");
        expect(state(w, "ENG-1")).toBe("Todo");
        // Nor does the same signed body sent again under a new delivery ID.
        const replay = await deliver(
            w,
            repo,
            "pull_request",
            fixture("pull_request.opened"),
            secret,
            "new-id",
        );
        expect(replay.data.message).toBe("already handled");
        expect(state(w, "ENG-1")).toBe("Todo");
    });

    it("finishes the issues when the pull request is merged", async () => {
        const { w, repo, secret } = setup();
        await deliver(w, repo, "pull_request", fixture("pull_request.opened"), secret);
        const r = await deliver(w, repo, "pull_request", fixture("pull_request.closed"), secret);
        expect(r.data.moved).toBe(2);
        expect([state(w, "ENG-1"), state(w, "ENG-2")]).toEqual(["Done", "Done"]);
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: "ENG-1" }).data.links[0].state).toBe(
            "merged",
        );
        // Closed without merging: linked as closed, nothing moves.
        w.call(OPERATOR, "updateIssue", { ...W, issue: "ENG-1", state: "In Progress" });
        const closed = fixture("pull_request.closed").replace('"merged": true', '"merged": false');
        expect((await deliver(w, repo, "pull_request", closed, secret)).data.moved).toBe(0);
        expect(state(w, "ENG-1")).toBe("In Progress");
    });

    it("links pull requests from forks without moving anything until they are merged", async () => {
        const { w, repo, secret } = setup();
        const fork = fixture("pull_request.opened").replace(
            '"repo": { "id": 7001, "name": "web", "full_name": "acme/web", "private": false }',
            '"repo": { "id": 8001, "name": "web", "full_name": "stranger/web", "private": false }',
        );
        const r = await deliver(w, repo, "pull_request", fork, secret);
        expect(r.data).toMatchObject({ linked: 2, moved: 0 });
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: "ENG-2" }).data.links).toHaveLength(1);
        expect(state(w, "ENG-1")).toBe("Todo");
    });

    it("follows the repository's settings, and links issues of every team when it names none", async () => {
        const { w, repo, secret } = setup(null);
        w.call(OPERATOR, "updateRepo", { ...W, repo, onOpen: "none", onMerge: "none" });
        const r = await deliver(w, repo, "pull_request", fixture("pull_request.opened"), secret);
        expect(r.data).toMatchObject({ linked: 3, moved: 0 });
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: "SEC-1" }).data.links).toHaveLength(1);
        expect(
            (await deliver(w, repo, "pull_request", fixture("pull_request.closed"), secret)).data
                .moved,
        ).toBe(0);
        expect(state(w, "ENG-1")).toBe("Todo");
    });

    it("links branches whose names mention an issue", async () => {
        const { w, repo, secret } = setup();
        const r = await deliver(w, repo, "create", fixture("create"), secret);
        expect(r.data.linked).toBe(1);
        const link = w.call(OPERATOR, "getIssue", { ...W, issue: "ENG-3" }).data.links[0];
        expect(link).toMatchObject({
            kind: "branch",
            ref: "feature/ENG-3-dark-mode",
            url: "https://github.com/acme/web/tree/feature%2FENG-3-dark-mode",
        });
        const lane = w.call(OPERATOR, "updateIssue", {
            ...W,
            issue: "ENG-3",
            agentReady: true,
            acceptance: "x",
        });
        expect(lane.status).toBe(200);
        const deleted = await deliver(w, repo, "delete", fixture("create"), secret);
        expect(deleted.data.linked).toBe(1);
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: "ENG-3" }).data.links[0].state).toBe(
            "deleted",
        );
    });

    it("links an issue that moved to another team by its old key, within the repository's teams", async () => {
        const { w, repo, secret } = setup();
        w.call(OPERATOR, "createTeam", { ...W, key: "WEB", name: "Web" });
        w.call(OPERATOR, "updateRepo", { ...W, repo, teams: ["ENG", "WEB"] });
        w.call(OPERATOR, "moveIssue", { ...W, issue: "ENG-3", team: "WEB" });
        const r = await deliver(w, repo, "create", fixture("create"), secret);
        expect(r.data.linked).toBe(1);
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: "WEB-1" }).data.links[0].ref).toBe(
            "feature/ENG-3-dark-mode",
        );
        // A repository limited to the old team no longer reaches the issue.
        w.call(OPERATOR, "updateRepo", { ...W, repo, teams: ["ENG"] });
        expect((await deliver(w, repo, "delete", fixture("create"), secret)).data.linked).toBe(0);
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: "WEB-1" }).data.links[0].state).toBe(
            "open",
        );
    });

    it("finds issue keys in branch names, titles and descriptions", () => {
        expect(
            mentionedKeys(
                "octo/eng-12-fix",
                "Fixes ENG-12 and WEB-3",
                "see ops-7, not UTF-8x or ENG-12345678901",
            ),
        ).toEqual(["ENG-12", "WEB-3", "OPS-7"]);
        expect(mentionedKeys("x".repeat(100))).toEqual([]);
    });

    it("hands out the webhook secret only once, to a browser session", () => {
        const { w } = setup();
        const repos = w.call(w.session("ada"), "listRepos", W).data.repos;
        expect(JSON.stringify(repos)).not.toContain("secret");
        expect(
            w.call(w.token("ada", ["read", "admin"]), "linkRepo", { ...W, fullName: "acme/api" })
                .status,
        ).toBe(403);
        expect(w.call(w.session("ada"), "linkRepo", { ...W, fullName: "not a repo" }).status).toBe(
            400,
        );
    });
});
