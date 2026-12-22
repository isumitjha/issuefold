import type { Ctx, IssueRow, TeamRow } from "../core/context.ts";
import { cleanLine, cleanText } from "../text.ts";

export class ImportError extends Error {}

/** What one import did (or, in a dry run, would do). */
export interface Report {
    source: string;
    dryRun: boolean;
    teams: { created: string[]; matched: string[] };
    states: number;
    labels: number;
    projects: number;
    milestones: number;
    issues: { created: number; skipped: number };
    comments: number;
    relations: number;
    unmatchedPeople: string[];
    warnings: string[];
    /** What the import will not do without being told to; a real run stops on these. */
    refused: string[];
}

export function emptyReport(source: string, dryRun: boolean): Report {
    return {
        source,
        dryRun,
        teams: { created: [], matched: [] },
        states: 0,
        labels: 0,
        projects: 0,
        milestones: 0,
        issues: { created: 0, skipped: 0 },
        comments: 0,
        relations: 0,
        unmatchedPeople: [],
        warnings: [],
        refused: [],
    };
}

/** The local row an imported record became, if it was imported before. */
export function mapped(
    ctx: Ctx,
    workspaceId: number,
    source: string,
    kind: string,
    id: string,
): number | null {
    return (
        ctx.db.get<{ local_id: number }>(
            "SELECT local_id FROM import_map WHERE workspace_id = $w AND source = $s AND kind = $k AND external_id = $e",
            { w: workspaceId, s: source, k: kind, e: id },
        )?.local_id ?? null
    );
}

export function remember(
    ctx: Ctx,
    workspaceId: number,
    source: string,
    kind: string,
    id: string,
    local: number,
): void {
    ctx.db.run(
        "INSERT OR REPLACE INTO import_map (workspace_id, source, kind, external_id, local_id) VALUES ($w, $s, $k, $e, $l)",
        { w: workspaceId, s: source, k: kind, e: id, l: local },
    );
}

export const title = (v: unknown) => cleanLine(String(v ?? "")).slice(0, 300) || "(untitled)";
export const body = (v: unknown, max = 50_000) =>
    cleanText(typeof v === "string" ? v : "").slice(0, max);
export const labelName = (v: unknown) =>
    cleanLine(String(v ?? ""))
        .replace(/,/g, " ")
        .slice(0, 40)
        .trim();

/** Milliseconds from an ISO time, or `fallback` if it is missing or not a time. */
export function ms(v: unknown, fallback: number): number {
    const t = typeof v === "string" ? Date.parse(v) : Number.NaN;
    return Number.isFinite(t) ? t : fallback;
}

export function optionalMs(v: unknown): number | null {
    const t = typeof v === "string" ? Date.parse(v) : Number.NaN;
    return Number.isFinite(t) ? t : null;
}

export const day = (v: unknown) =>
    typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null;

export const color = (v: unknown) => {
    const s = typeof v === "string" ? v.trim() : "";
    const hex = s.startsWith("#") ? s : `#${s}`;
    return /^#[0-9a-f]{6}$/i.test(hex) ? hex.toLowerCase() : undefined;
};

/**
 * Inserts an imported issue, keeping its old number when the team has it free so keys like
 * ENG-42 still point at the same issue; otherwise it gets the team's next number.
 */
export function insertImported(
    ctx: Ctx,
    team: TeamRow,
    number: number | null,
    fields: { title: string; stateId: number; createdAt: number; updatedAt: number },
): IssueRow {
    const free =
        number !== null &&
        Number.isSafeInteger(number) &&
        number > 0 &&
        ctx.db.get(
            `SELECT 1 FROM issues WHERE team_id = $t AND number = $n
             UNION ALL SELECT 1 FROM issue_aliases WHERE team_id = $t AND number = $n`,
            { t: team.id, n: number },
        ) === undefined;
    const n = free
        ? (number as number)
        : (
              ctx.db.get<{ n: number }>("SELECT next_number AS n FROM teams WHERE id = $t", {
                  t: team.id,
              }) as { n: number }
          ).n;
    ctx.db.run("UPDATE teams SET next_number = MAX(next_number, $n + 1) WHERE id = $t", {
        t: team.id,
        n,
    });
    const { id } = ctx.db.run(
        `INSERT INTO issues (workspace_id, team_id, number, title, state_id, created_at, updated_at)
         VALUES ($w, $t, $n, $title, $s, $c, $u)`,
        {
            w: team.workspace_id,
            t: team.id,
            n,
            title: fields.title,
            s: fields.stateId,
            c: fields.createdAt,
            u: fields.updatedAt,
        },
    );
    return ctx.db.get<IssueRow>("SELECT * FROM issues WHERE id = $id", { id }) as IssueRow;
}

type Obj = Record<string, unknown>;
export const obj = (v: unknown): Obj =>
    typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : {};
export const nodes = (v: unknown): Obj[] => {
    const n = obj(v).nodes;
    return Array.isArray(n) ? n.map(obj) : [];
};
export const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
