import { describe, expect, it } from "vitest";
import { ftsQuery } from "../src/core/issues.ts";
import { OPERATOR, world } from "./helpers.ts";

const W = { workspace: "acme" };

describe("full-text search", () => {
    it("finds words in titles, descriptions and acceptance criteria, best matches first", () => {
        const w = world();
        w.issue("ENG", "Login page is slow", { description: "Takes ten seconds on mobile" });
        w.issue("ENG", "Billing export", {
            description: "Customers want the login history in the export too",
        });
        w.issue("ENG", "Rate limits", {
            agentReady: true,
            acceptance: "- [ ] Repeated logins are refused after 10 tries",
        });
        w.issue("ENG", "Unrelated");
        const r = w.call(w.session("ben"), "searchIssues", { ...W, q: "login" }).data.results;
        // A word in the title counts most; "logins" matches "login" (stemming).
        expect(r.map((x: { issue: { key: string } }) => x.issue.key)).toEqual([
            "ENG-1",
            "ENG-2",
            "ENG-3",
        ]);
        expect(r[1].snippet).toContain("**login**");
        expect(r[2].snippet).toContain("**logins**");
    });

    it("matches word beginnings, opens an issue by its key, and lists with q", () => {
        const w = world();
        w.issue("ENG", "Authentication overhaul");
        w.issue("ENG", "Second");
        const ben = w.session("ben");
        expect(
            w.call(ben, "searchIssues", { ...W, q: "authent" }).data.results[0].issue.title,
        ).toBe("Authentication overhaul");
        expect(
            w
                .call(ben, "searchIssues", { ...W, q: "eng-2" })
                .data.results.map((x: { issue: { key: string } }) => x.issue.key),
        ).toEqual(["ENG-2"]);
        expect(w.call(ben, "listIssues", { ...W, q: "overhaul" }).data.issues).toHaveLength(1);
    });

    it("follows edits and deletions", () => {
        const w = world();
        const key = w.issue("ENG", "Old words");
        w.call(OPERATOR, "updateIssue", { ...W, issue: key, title: "Fresh words" });
        const find = (q: string) =>
            w.call(OPERATOR, "searchIssues", { ...W, q }).data.results.length;
        expect([find("old"), find("fresh")]).toEqual([0, 1]);
        w.call(OPERATOR, "deleteIssue", { ...W, issue: key });
        expect(find("fresh")).toBe(0);
    });

    it("treats search syntax as plain words, so no query is an error", () => {
        expect(ftsQuery('title:"x" OR NEAR(a b) * -c ^d')).toBe(
            '"title"* "x"* "OR"* "NEAR"* "a"* "b"* "c"* "d"*',
        );
        expect(ftsQuery("  ")).toBeNull();
        const w = world();
        w.issue("ENG", 'Quotes "and" stars');
        for (const q of ['"', "AND", "*", "NOT x", "a:b", "(", "issues_fts", "' OR 1=1 --"]) {
            const r = w.call(OPERATOR, "searchIssues", { ...W, q });
            expect([q, r.status]).toEqual([q, 200]);
            expect(w.call(OPERATOR, "listIssues", { ...W, q }).status).toBe(200);
        }
    });
});
