import { randomBytes } from "node:crypto";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

// node:sqlite is still marked experimental in Node 24 and 26; this module is the only place
// that touches it.

export const APP_ID = "issuefold";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS lease (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    owner TEXT NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS workspaces (
    id INTEGER PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
-- People sign in with a password; agents only ever use API tokens and can never be admins.
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    workspace_id INTEGER NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('person', 'agent')),
    handle TEXT NOT NULL COLLATE NOCASE,
    name TEXT NOT NULL,
    email TEXT COLLATE NOCASE,
    role TEXT NOT NULL CHECK (role IN ('admin', 'member', 'viewer')),
    password_hash TEXT,
    disabled_at INTEGER,
    created_at INTEGER NOT NULL,
    CHECK (kind = 'person' OR (role <> 'admin' AND password_hash IS NULL AND email IS NULL)),
    UNIQUE (workspace_id, handle)
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email ON users (workspace_id, email)
    WHERE email IS NOT NULL;
CREATE TABLE IF NOT EXISTS teams (
    id INTEGER PRIMARY KEY,
    workspace_id INTEGER NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    key TEXT NOT NULL COLLATE NOCASE,
    name TEXT NOT NULL,
    -- Private teams, their issues and everything about them are seen only by their members
    -- and workspace admins.
    private INTEGER NOT NULL DEFAULT 0,
    next_number INTEGER NOT NULL DEFAULT 1,
    cycle_weeks INTEGER CHECK (cycle_weeks IS NULL OR cycle_weeks BETWEEN 1 AND 8),
    cycle_start TEXT,
    -- A claim with no update by its agent for this many hours is released; 0 keeps claims.
    claim_hours INTEGER NOT NULL DEFAULT 24 CHECK (claim_hours BETWEEN 0 AND 720),
    created_at INTEGER NOT NULL,
    UNIQUE (workspace_id, key)
);
CREATE TABLE IF NOT EXISTS team_members (
    team_id INTEGER NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    PRIMARY KEY (team_id, user_id)
);
CREATE TABLE IF NOT EXISTS states (
    id INTEGER PRIMARY KEY,
    team_id INTEGER NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
    name TEXT NOT NULL COLLATE NOCASE,
    type TEXT NOT NULL CHECK (type IN ('backlog', 'unstarted', 'started', 'done', 'canceled')),
    position INTEGER NOT NULL,
    UNIQUE (team_id, name)
);
CREATE TABLE IF NOT EXISTS labels (
    id INTEGER PRIMARY KEY,
    workspace_id INTEGER NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    name TEXT NOT NULL COLLATE NOCASE,
    color TEXT NOT NULL,
    UNIQUE (workspace_id, name)
);
-- What a new issue of the team starts with, unless its creator sets it. Labels are names.
CREATE TABLE IF NOT EXISTS templates (
    id INTEGER PRIMARY KEY,
    team_id INTEGER NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
    name TEXT NOT NULL COLLATE NOCASE,
    description TEXT NOT NULL DEFAULT '',
    acceptance TEXT NOT NULL DEFAULT '',
    priority INTEGER NOT NULL DEFAULT 0 CHECK (priority BETWEEN 0 AND 4),
    labels TEXT NOT NULL DEFAULT '[]',
    agent_ready INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE (team_id, name),
    CHECK (agent_ready = 0 OR acceptance <> '')
);
CREATE TABLE IF NOT EXISTS projects (
    id INTEGER PRIMARY KEY,
    workspace_id INTEGER NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    name TEXT NOT NULL COLLATE NOCASE,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'planned'
        CHECK (status IN ('planned', 'started', 'paused', 'completed', 'canceled')),
    lead_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
    target_date TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (workspace_id, name)
);
CREATE TABLE IF NOT EXISTS milestones (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    name TEXT NOT NULL COLLATE NOCASE,
    target_date TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (project_id, name)
);
-- Cycles follow each other without gaps; ends_on is the first day after the cycle.
CREATE TABLE IF NOT EXISTS cycles (
    id INTEGER PRIMARY KEY,
    team_id INTEGER NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    starts_on TEXT NOT NULL,
    ends_on TEXT NOT NULL,
    completed_at INTEGER,
    UNIQUE (team_id, number)
);
CREATE TABLE IF NOT EXISTS issues (
    id INTEGER PRIMARY KEY,
    workspace_id INTEGER NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    team_id INTEGER NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    state_id INTEGER NOT NULL REFERENCES states (id),
    priority INTEGER NOT NULL DEFAULT 0 CHECK (priority BETWEEN 0 AND 4),
    estimate INTEGER CHECK (estimate IS NULL OR estimate BETWEEN 0 AND 100),
    assignee_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
    creator_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
    -- The author's name when an importer could not match them to anyone here.
    external_creator TEXT,
    due_date TEXT,
    parent_id INTEGER REFERENCES issues (id) ON DELETE SET NULL,
    project_id INTEGER REFERENCES projects (id) ON DELETE SET NULL,
    milestone_id INTEGER REFERENCES milestones (id) ON DELETE SET NULL,
    cycle_id INTEGER REFERENCES cycles (id) ON DELETE SET NULL,
    -- An agent may take it: it says what "done" means in its acceptance criteria.
    agent_ready INTEGER NOT NULL DEFAULT 0,
    acceptance TEXT NOT NULL DEFAULT '',
    claimed_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
    claimed_at INTEGER,
    -- When the claimer last did something to the issue: the claim's lease runs from here.
    claim_touched_at INTEGER,
    -- Whose claim went stale and was released, until someone claims the issue again.
    stale_claim TEXT,
    branch TEXT,
    pr_url TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    started_at INTEGER,
    completed_at INTEGER,
    canceled_at INTEGER,
    UNIQUE (team_id, number),
    CHECK (agent_ready = 0 OR acceptance <> '')
);
CREATE INDEX IF NOT EXISTS issues_state ON issues (team_id, state_id);
CREATE INDEX IF NOT EXISTS issues_assignee ON issues (assignee_id);
CREATE INDEX IF NOT EXISTS issues_claimed ON issues (claimed_by);
CREATE INDEX IF NOT EXISTS issues_parent ON issues (parent_id);
CREATE INDEX IF NOT EXISTS issues_project ON issues (project_id);
CREATE INDEX IF NOT EXISTS issues_cycle ON issues (cycle_id);
-- Keys an issue had in other teams before it moved, so links to them keep working.
CREATE TABLE IF NOT EXISTS issue_aliases (
    team_id INTEGER NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    issue_id INTEGER NOT NULL REFERENCES issues (id) ON DELETE CASCADE,
    PRIMARY KEY (team_id, number)
);
CREATE INDEX IF NOT EXISTS issue_aliases_issue ON issue_aliases (issue_id);
CREATE TABLE IF NOT EXISTS issue_labels (
    issue_id INTEGER NOT NULL REFERENCES issues (id) ON DELETE CASCADE,
    label_id INTEGER NOT NULL REFERENCES labels (id) ON DELETE CASCADE,
    PRIMARY KEY (issue_id, label_id)
);
-- "blocks" and "duplicates" read from issue_id to other_id; "related" goes both ways.
CREATE TABLE IF NOT EXISTS relations (
    id INTEGER PRIMARY KEY,
    issue_id INTEGER NOT NULL REFERENCES issues (id) ON DELETE CASCADE,
    other_id INTEGER NOT NULL REFERENCES issues (id) ON DELETE CASCADE,
    type TEXT NOT NULL CHECK (type IN ('blocks', 'duplicates', 'related')),
    created_at INTEGER NOT NULL,
    UNIQUE (issue_id, other_id, type),
    CHECK (issue_id <> other_id)
);
CREATE INDEX IF NOT EXISTS relations_other ON relations (other_id);
CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY,
    issue_id INTEGER NOT NULL REFERENCES issues (id) ON DELETE CASCADE,
    author_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
    external_author TEXT,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS comments_issue ON comments (issue_id, created_at);
CREATE TABLE IF NOT EXISTS activity (
    id INTEGER PRIMARY KEY,
    issue_id INTEGER NOT NULL REFERENCES issues (id) ON DELETE CASCADE,
    actor_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
    -- Who acted when it was not a user: "operator", "github", "cycle", an importer.
    actor_label TEXT,
    kind TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS activity_issue ON activity (issue_id, id);
CREATE INDEX IF NOT EXISTS activity_actor ON activity (actor_id, issue_id);
CREATE TABLE IF NOT EXISTS views (
    id INTEGER PRIMARY KEY,
    workspace_id INTEGER NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    owner_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    filters TEXT NOT NULL,
    shared INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
-- One-time links that let a person set their password: an invitation or a reset.
CREATE TABLE IF NOT EXISTS invites (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
);
CREATE TABLE IF NOT EXISTS api_tokens (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    scopes TEXT NOT NULL,
    -- A JSON list of team IDs the token is limited to; NULL for every team its user can see.
    teams TEXT,
    created_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    last_used_at INTEGER
);
CREATE TABLE IF NOT EXISTS github_repos (
    id INTEGER PRIMARY KEY,
    workspace_id INTEGER NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    full_name TEXT NOT NULL COLLATE NOCASE,
    secret TEXT NOT NULL,
    teams TEXT,
    on_open TEXT NOT NULL DEFAULT 'started' CHECK (on_open IN ('started', 'none')),
    on_merge TEXT NOT NULL DEFAULT 'done' CHECK (on_merge IN ('done', 'none')),
    created_at INTEGER NOT NULL,
    UNIQUE (workspace_id, full_name)
);
CREATE TABLE IF NOT EXISTS github_links (
    id INTEGER PRIMARY KEY,
    issue_id INTEGER NOT NULL REFERENCES issues (id) ON DELETE CASCADE,
    repo_id INTEGER NOT NULL REFERENCES github_repos (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('branch', 'pr')),
    ref TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open', 'merged', 'closed', 'deleted')),
    author TEXT,
    updated_at INTEGER NOT NULL,
    UNIQUE (issue_id, repo_id, kind, ref)
);
CREATE TABLE IF NOT EXISTS github_deliveries (
    repo_id INTEGER NOT NULL REFERENCES github_repos (id) ON DELETE CASCADE,
    delivery TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    PRIMARY KEY (repo_id, delivery)
);
CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY,
    workspace_id INTEGER REFERENCES workspaces (id) ON DELETE CASCADE,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT '{}',
    ip TEXT,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_workspace ON audit (workspace_id, id);
-- Which local row an imported record became, so running an import again adds only what is new.
CREATE TABLE IF NOT EXISTS import_map (
    workspace_id INTEGER NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    kind TEXT NOT NULL,
    external_id TEXT NOT NULL,
    local_id INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, source, kind, external_id)
);
CREATE VIRTUAL TABLE IF NOT EXISTS issues_fts USING fts5 (
    title, description, acceptance, content = 'issues', content_rowid = 'id',
    tokenize = 'porter unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS issues_fts_insert AFTER INSERT ON issues BEGIN
    INSERT INTO issues_fts (rowid, title, description, acceptance)
        VALUES (new.id, new.title, new.description, new.acceptance);
END;
CREATE TRIGGER IF NOT EXISTS issues_fts_delete AFTER DELETE ON issues BEGIN
    INSERT INTO issues_fts (issues_fts, rowid, title, description, acceptance)
        VALUES ('delete', old.id, old.title, old.description, old.acceptance);
END;
CREATE TRIGGER IF NOT EXISTS issues_fts_update AFTER UPDATE OF title, description, acceptance
    ON issues BEGIN
    INSERT INTO issues_fts (issues_fts, rowid, title, description, acceptance)
        VALUES ('delete', old.id, old.title, old.description, old.acceptance);
    INSERT INTO issues_fts (rowid, title, description, acceptance)
        VALUES (new.id, new.title, new.description, new.acceptance);
END;
`;

export type Params = Record<string, SQLInputValue>;

/** A SQLite database with statement caching and nestable transactions. */
export class Db {
    readonly sql: DatabaseSync;
    private readonly statements = new Map<string, StatementSync>();
    private depth = 0;

    constructor(path: string) {
        this.sql = new DatabaseSync(path);
        this.sql.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
        if (path !== ":memory:") this.sql.exec("PRAGMA journal_mode = WAL;");
        this.sql.exec(SCHEMA);
        const app = this.get<{ value: string }>("SELECT value FROM meta WHERE key = 'app'");
        if (app === undefined) {
            this.run(
                "INSERT OR IGNORE INTO meta (key, value) VALUES ('app', $app), ('schema', '1')",
                { app: APP_ID },
            );
        } else if (app.value !== APP_ID) {
            throw new Error(`${path} belongs to another application`);
        }
        this.run("INSERT OR IGNORE INTO meta (key, value) VALUES ('secret', $s)", {
            s: randomBytes(32).toString("hex"),
        });
    }

    private prepare(sql: string): StatementSync {
        let stmt = this.statements.get(sql);
        if (stmt === undefined) {
            stmt = this.sql.prepare(sql);
            this.statements.set(sql, stmt);
        }
        return stmt;
    }

    get<T>(sql: string, params: Params = {}): T | undefined {
        return this.prepare(sql).get(params) as T | undefined;
    }

    all<T>(sql: string, params: Params = {}): T[] {
        return this.prepare(sql).all(params) as T[];
    }

    run(sql: string, params: Params = {}): { changes: number; id: number } {
        const r = this.prepare(sql).run(params);
        return { changes: Number(r.changes), id: Number(r.lastInsertRowid) };
    }

    meta(key: string): string | null {
        return (
            this.get<{ value: string }>("SELECT value FROM meta WHERE key = $key", { key })
                ?.value ?? null
        );
    }

    /** Runs `fn` in a transaction (a savepoint when nested): all of it happens or none of it. */
    tx<T>(fn: () => T): T {
        return this.scoped(fn, false);
    }

    /** Runs `fn` and then undoes every change it made: a dry run with real validation. */
    rollback<T>(fn: () => T): T {
        return this.scoped(fn, true);
    }

    private scoped<T>(fn: () => T, undo: boolean): T {
        const name = `sp${this.depth}`;
        // IMMEDIATE takes the write lock up front, so two processes can't both read an issue
        // as unclaimed and then both claim it.
        this.sql.exec(this.depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${name}`);
        this.depth++;
        try {
            const result = fn();
            this.depth--;
            if (undo) this.abort(name);
            else this.sql.exec(this.depth === 0 ? "COMMIT" : `RELEASE ${name}`);
            return result;
        } catch (err) {
            this.depth--;
            this.abort(name);
            throw err;
        }
    }

    private abort(name: string): void {
        if (this.depth === 0) this.sql.exec("ROLLBACK");
        else this.sql.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
    }

    close(): void {
        this.statements.clear();
        this.sql.close();
    }
}
