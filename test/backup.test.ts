import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openApp } from "../src/app.ts";
import { BackupError, backup, inspect, restore, takeLease } from "../src/backup.ts";
import { main } from "../src/cli.ts";
import { Db } from "../src/db.ts";
import { OPERATOR } from "./helpers.ts";

const W = { workspace: "acme" };

function seeded(dir: string) {
    const app = openApp({
        dbPath: join(dir, "issuefold.db"),
        baseUrl: "https://issues.example.com",
    });
    const call = (op: string, p: Record<string, unknown>) => app.api.call(OPERATOR, "local", op, p);
    call("createWorkspace", { slug: "acme", name: "Acme", adminEmail: "ada@example.com" });
    call("createTeam", { ...W, key: "ENG", name: "Engineering" });
    call("createIssue", {
        ...W,
        team: "ENG",
        title: "Survives the round trip",
        description: "with **Markdown**",
    });
    call("addComment", { ...W, issue: "ENG-1", body: "and a comment" });
    return { app, call };
}

describe("backup and restore", () => {
    it("copies a live database, and restores it after saving the current one", () => {
        const dir = mkdtempSync(join(tmpdir(), "issuefold-backup-"));
        const { app, call } = seeded(dir);
        const file = join(dir, "backup.db");
        expect(backup(app.db, file).bytes).toBeGreaterThan(0);
        expect(inspect(file)).toEqual({
            workspaces: 1,
            members: 1,
            teams: 1,
            issues: 1,
            comments: 1,
            projects: 0,
        });
        expect(() => backup(app.db, file)).toThrow(BackupError);
        call("deleteIssue", { ...W, issue: "ENG-1" });
        // A running server holds the lease, so restore refuses.
        takeLease(app.db, "server", Date.now());
        expect(() =>
            restore(join(dir, "issuefold.db"), file, Date.now(), (p) => new Db(p)),
        ).toThrow("stop it first");
        app.db.run("DELETE FROM lease");
        app.db.close();
        const r = restore(join(dir, "issuefold.db"), file, Date.now(), (p) => new Db(p));
        expect(r.saved && existsSync(r.saved)).toBe(true);
        const back = openApp({
            dbPath: join(dir, "issuefold.db"),
            baseUrl: "https://issues.example.com",
        });
        const issue = back.api.call(OPERATOR, "local", "getIssue", { ...W, issue: "ENG-1" });
        expect(issue.data).toMatchObject({
            issue: { title: "Survives the round trip", description: "with **Markdown**" },
            comments: [{ body: "and a comment" }],
        });
        // Search still works on the restored copy.
        expect(
            (
                back.api.call(OPERATOR, "local", "searchIssues", { ...W, q: "round" }).data as {
                    results: unknown[];
                }
            ).results,
        ).toHaveLength(1);
        back.db.close();
    });

    it("refuses files that are not issuefold databases", () => {
        const dir = mkdtempSync(join(tmpdir(), "issuefold-backup-"));
        const junk = join(dir, "junk.db");
        writeFileSync(junk, "not a database at all");
        expect(() => inspect(junk)).toThrow(BackupError);
        expect(() => inspect(join(dir, "missing.db"))).toThrow("does not exist");
    });

    it("runs from the command line, restoring only with --yes", async () => {
        const dir = mkdtempSync(join(tmpdir(), "issuefold-backup-"));
        seeded(dir).app.db.close();
        const out: string[] = [];
        const err: string[] = [];
        const io = {
            env: { ISSUEFOLD_DATA_DIR: dir },
            out: (t: string) => out.push(t),
            err: (t: string) => err.push(t),
        };
        const file = join(dir, "cli-backup.db");
        expect(await main(["backup", file], io)).toBe(0);
        expect(await main(["restore", file], io)).toBe(0);
        expect(err.pop()).toContain("Dry run");
        expect(await main(["restore", file, "--yes"], io)).toBe(0);
        expect(out.pop()).toContain("Restored. The previous database is saved as");
        expect(await main(["backup", file], io)).toBe(1);
    });
});
