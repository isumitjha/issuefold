import { describe, expect, it } from "vitest";
import { OPERATOR, world } from "./helpers.ts";

const W = { workspace: "acme" };
const DAY = 86_400_000;

describe("cycles", () => {
    it("start when a team turns them on, with the next two ready to plan into", () => {
        const w = world();
        const r = w.call(OPERATOR, "updateTeam", {
            ...W,
            team: "ENG",
            cycleWeeks: 1,
            cycleStart: "2026-06-01",
        });
        expect(r.data.team.cycles).toEqual({ weeks: 1, start: "2026-06-01" });
        const cycles = w.call(OPERATOR, "listCycles", { ...W, team: "ENG" }).data.cycles;
        expect(
            cycles.map(
                (c: { number: number; startsOn: string; endsOn: string; status: string }) => [
                    c.number,
                    c.startsOn,
                    c.endsOn,
                    c.status,
                ],
            ),
        ).toEqual([
            [3, "2026-06-15", "2026-06-22", "upcoming"],
            [2, "2026-06-08", "2026-06-15", "upcoming"],
            [1, "2026-06-01", "2026-06-08", "current"],
        ]);
    });

    it("roll unfinished issues over into the next cycle when one ends, and leave finished ones", () => {
        const w = world();
        w.call(OPERATOR, "updateTeam", {
            ...W,
            team: "ENG",
            cycleWeeks: 1,
            cycleStart: "2026-06-01",
        });
        const open = w.issue("ENG", "Still going", { cycle: "current", estimate: 2 });
        const started = w.issue("ENG", "Half done", { cycle: "current", state: "In Progress" });
        const done = w.issue("ENG", "Finished", { cycle: "current", state: "Done", estimate: 3 });
        const later = w.issue("ENG", "Planned", { cycle: "next" });
        const current = w
            .call(OPERATOR, "listCycles", { ...W, team: "ENG" })
            .data.cycles.find((c: { number: number }) => c.number === 1);
        expect(current).toMatchObject({ issues: 3, done: 1, points: 5, donePoints: 3 });

        w.now.ms += 8 * DAY;
        const cycles = w.call(OPERATOR, "listCycles", { ...W, team: "ENG" }).data.cycles;
        expect(cycles.find((c: { number: number }) => c.number === 1)).toMatchObject({
            status: "completed",
            issues: 1,
            done: 1,
        });
        expect(cycles.find((c: { number: number }) => c.number === 2)).toMatchObject({
            status: "current",
            issues: 3,
        });
        expect(cycles.find((c: { number: number }) => c.number === 4)).toMatchObject({
            status: "upcoming",
        });
        const cycleOf = (key: string) => w.call(OPERATOR, "getIssue", { ...W, issue: key }).data;
        expect([open, started, done, later].map((k) => cycleOf(k).issue.cycle)).toEqual([
            2, 2, 1, 2,
        ]);
        expect(cycleOf(open).history.at(-1)).toMatchObject({
            actor: "cycle",
            kind: "cycle",
            detail: { from: 1, to: 2, rolledOver: true },
        });
        expect(w.call(OPERATOR, "updateIssue", { ...W, issue: done, cycle: "1" }).data.error).toBe(
            "cycle 1 is over",
        );
    });

    it("roll over across a gap, into the cycle that holds today", () => {
        const w = world();
        w.call(OPERATOR, "updateTeam", {
            ...W,
            team: "ENG",
            cycleWeeks: 2,
            cycleStart: "2026-06-01",
        });
        const key = w.issue("ENG", "Long running", { cycle: "current" });
        // The server was off for seven weeks: cycles 1 to 3 have all ended.
        w.now.ms += 49 * DAY;
        const cycles = w.call(OPERATOR, "listCycles", { ...W, team: "ENG" }).data.cycles;
        const current = cycles.find((c: { status: string }) => c.status === "current");
        expect(current).toMatchObject({ startsOn: "2026-07-13", endsOn: "2026-07-27" });
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: key }).data.issue.cycle).toBe(
            current.number,
        );
        expect(cycles.filter((c: { status: string }) => c.status === "upcoming")).toHaveLength(2);
    });

    it("change length for cycles that have not started, and stop when turned off", () => {
        const w = world();
        w.call(OPERATOR, "updateTeam", {
            ...W,
            team: "ENG",
            cycleWeeks: 1,
            cycleStart: "2026-06-01",
        });
        const planned = w.issue("ENG", "Next week", { cycle: "next" });
        w.call(OPERATOR, "updateTeam", { ...W, team: "ENG", cycleWeeks: 2 });
        const dates = w
            .call(OPERATOR, "listCycles", { ...W, team: "ENG" })
            .data.cycles.map(
                (c: { startsOn: string; endsOn: string }) => `${c.startsOn}..${c.endsOn}`,
            );
        expect(dates).toEqual([
            "2026-06-22..2026-07-06",
            "2026-06-08..2026-06-22",
            "2026-06-01..2026-06-08",
        ]);
        w.call(OPERATOR, "updateTeam", { ...W, team: "ENG", cycleWeeks: 0 });
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: planned }).data.issue.cycle).toBeNull();
        expect(
            w.call(OPERATOR, "createIssue", { ...W, team: "ENG", title: "x", cycle: "current" })
                .data.error,
        ).toBe("ENG does not use cycles");
    });
});
