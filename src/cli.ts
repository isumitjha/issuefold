import { mkdirSync, readFileSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { type App, openApp } from "./app.ts";
import { BackupError, backup, inspect, releaseLease, restore, takeLease } from "./backup.ts";
import { type Client, HttpClient, LocalClient } from "./client.ts";
import { ConfigError, dbPath, loadConfig } from "./config.ts";
import type { TeamRow } from "./core/context.ts";
import { workspaceBySlug } from "./core/workspaces.ts";
import { Db } from "./db.ts";
import { ImportError, type Report } from "./importer/common.ts";
import { flatten, importGithub } from "./importer/github.ts";
import { fetchLinear, importLinear, type LinearExport } from "./importer/linear.ts";
import { McpServer, serveStdio } from "./mcp.ts";
import { listen } from "./node.ts";
import { buildOpenApi } from "./openapi.ts";
import { isChange, OPERATIONS, type Operation } from "./operations.ts";
import { VERSION } from "./version.ts";

export interface Io {
    env: Record<string, string | undefined>;
    out: (text: string) => void;
    err: (text: string) => void;
    stdin?: Readable;
    stdout?: Writable;
    /** Lets tests replace the network for `import linear`. */
    fetch?: typeof fetch;
}

const kebab = (name: string) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
/** "--admin-email" names the parameter adminEmail. */
const camel = (name: string) => name.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
const COMMANDS = new Map<string, Operation>(OPERATIONS.map((op) => [kebab(op.name), op]));

const HELP = `issuefold ${VERSION}: an issue tracker you host yourself, for people and coding agents

Server:
  issuefold serve                        run the web server (settings come from the environment)
  issuefold backup FILE                  copy the database to FILE (safe while the server runs)
  issuefold restore FILE [--yes]         replace the database with a backup (server stopped)
  issuefold import linear --workspace SLUG [--file FILE] [--merge-private-into-public] [--yes]
                                        import from Linear's API (key in LINEAR_API_KEY) or a file
  issuefold import github --workspace SLUG --team KEY --repo OWNER/NAME --issues FILE
                         [--comments FILE] [--yes]
                                        import a repository's issues saved with gh api
  issuefold mcp --workspace SLUG         an MCP server on stdin and stdout, as the user of
                                        ISSUEFOLD_TOKEN on ISSUEFOLD_URL (--operator: the local
                                        database, with no limits)
  issuefold openapi                      print the OpenAPI document

API (every operation of the JSON API; run "issuefold ops" for the list):
  issuefold create-workspace --slug acme --name "Acme" --admin-email you@example.com --yes
  issuefold list-issues --workspace acme --team ENG --open true
  issuefold claim-issue --workspace acme --issue ENG-12 --yes

Changes are dry runs unless --yes is given. Commands work on the local database
(ISSUEFOLD_DATA_DIR) as the operator, or on a server when ISSUEFOLD_URL and ISSUEFOLD_TOKEN are set.
`;

/** "--name value", "--name=value" and bare "--flag" (true). */
function parseArgs(args: string[]): { positional: string[]; flags: Map<string, string> } {
    const positional: string[] = [];
    const flags = new Map<string, string>();
    for (let i = 0; i < args.length; i++) {
        const a = args[i] as string;
        if (!a.startsWith("--")) {
            positional.push(a);
            continue;
        }
        const eq = a.indexOf("=");
        if (eq > 0) flags.set(a.slice(2, eq), a.slice(eq + 1));
        else if (i + 1 < args.length && !(args[i + 1] as string).startsWith("--"))
            flags.set(a.slice(2), args[++i] as string);
        else flags.set(a.slice(2), "true");
    }
    return { positional, flags };
}

function localApp(env: Io["env"]): App {
    const config = loadConfig(env);
    mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    return openApp({ dbPath: config.dbPath, baseUrl: config.baseUrl });
}

function client(io: Io): { client: Client; close: () => void } {
    const url = io.env.ISSUEFOLD_URL;
    if (url) {
        const file = io.env.ISSUEFOLD_TOKEN_FILE;
        const token = (file ? readFileSync(file, "utf8") : (io.env.ISSUEFOLD_TOKEN ?? "")).trim();
        if (!token)
            throw new ConfigError(
                "ISSUEFOLD_URL is set, so ISSUEFOLD_TOKEN (or ISSUEFOLD_TOKEN_FILE) is needed too",
            );
        return { client: new HttpClient(url, token), close: () => {} };
    }
    const app = localApp(io.env);
    return { client: new LocalClient(app.api), close: () => app.db.close() };
}

async function runOperation(op: Operation, flags: Map<string, string>, io: Io): Promise<number> {
    const yes = flags.get("yes") === "true";
    flags.delete("yes");
    const params: Record<string, unknown> = Object.fromEntries(
        [...flags].map(([k, v]) => [camel(k), v]),
    );
    if (isChange(op)) params.dryRun = yes ? "false" : "true";
    const { client: c, close } = client(io);
    try {
        const r = await c.call(op.name, params, true);
        if (r.status >= 400) {
            io.err(
                `error ${r.status}: ${(r.data as { error?: string }).error ?? JSON.stringify(r.data)}\n`,
            );
            return 1;
        }
        io.out(`${JSON.stringify(r.data, null, 2)}\n`);
        if (isChange(op) && !yes)
            io.err("Dry run: nothing was changed. Rerun with --yes to do it.\n");
        return 0;
    } finally {
        close();
    }
}

async function serve(io: Io): Promise<number> {
    const config = loadConfig(io.env);
    const log = (m: string) => io.err(`${new Date().toISOString()} ${m}\n`);
    mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    const app = openApp({ dbPath: config.dbPath, baseUrl: config.baseUrl, log });
    const owner = `${process.pid}-${Math.random().toString(36).slice(2)}`;
    if (!takeLease(app.db, owner, Date.now())) {
        io.err("another issuefold server is using this database\n");
        app.db.close();
        return 1;
    }
    let server: Awaited<ReturnType<typeof listen>>;
    try {
        server = await listen((req, ip) => app.web.handle(req, ip), {
            host: config.host,
            port: config.port,
            baseUrl: config.baseUrl,
            trustProxy: config.trustProxy,
            log,
        });
    } catch (err) {
        releaseLease(app.db, owner);
        app.db.close();
        throw err;
    }
    const upkeep = () => {
        try {
            app.api.upkeep();
        } catch (err) {
            log(`cycle upkeep failed: ${(err as Error).message}`);
        }
    };
    const timers = [
        setInterval(upkeep, 60_000),
        setInterval(() => {
            if (!takeLease(app.db, owner, Date.now()))
                log("lost the database lease to another server");
        }, 30_000),
    ];
    upkeep();
    log(
        `issuefold ${VERSION} listening on ${config.host}:${config.port}, served as ${config.baseUrl}`,
    );
    await new Promise<void>((resolve) => {
        const stop = () => {
            for (const t of timers) clearInterval(t);
            server.close(() => resolve());
        };
        process.once("SIGTERM", stop);
        process.once("SIGINT", stop);
    });
    releaseLease(app.db, owner);
    app.db.close();
    log("stopped");
    return 0;
}

function readJson(file: string): unknown {
    try {
        return JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
        throw new ImportError(`${file}: ${(err as Error).message}`);
    }
}

async function runImport(
    source: string | undefined,
    flags: Map<string, string>,
    io: Io,
): Promise<number> {
    if (source !== "linear" && source !== "github")
        throw new ConfigError(
            "usage: issuefold import linear|github --workspace SLUG … (see issuefold help)",
        );
    const slug = flags.get("workspace");
    if (!slug) throw new ConfigError("--workspace is required");
    const yes = flags.get("yes") === "true";
    const app = localApp(io.env);
    try {
        const ws = workspaceBySlug(app.ctx, slug);
        if (ws === null)
            throw new ConfigError(
                `no workspace ${slug}; create it first with issuefold create-workspace`,
            );
        let run: () => Report;
        if (source === "linear") {
            let data: LinearExport;
            const file = flags.get("file");
            if (file) data = readJson(file) as LinearExport;
            else {
                const key = io.env.LINEAR_API_KEY ?? "";
                if (!key)
                    throw new ConfigError("set LINEAR_API_KEY, or pass --file with an export");
                io.err("Reading from Linear's API (read-only)…\n");
                data = await fetchLinear(key, {
                    log: (l) => io.err(`  ${l}\n`),
                    ...(io.fetch ? { fetch: io.fetch } : {}),
                });
            }
            const privateIntoPublic = flags.get("merge-private-into-public") === "true";
            run = () => importLinear(app.ctx, ws, data, !yes, { privateIntoPublic });
        } else {
            const key = (flags.get("team") ?? "").toUpperCase();
            const team = app.db.get<TeamRow>(
                "SELECT * FROM teams WHERE workspace_id = $w AND key = $k",
                { w: ws.id, k: key },
            );
            if (team === undefined)
                throw new ConfigError(
                    `--team must be an existing team key (create it with issuefold create-team)`,
                );
            const repo = flags.get("repo") ?? "";
            const issuesFile = flags.get("issues");
            if (!issuesFile) throw new ConfigError("--issues FILE is required");
            const issues = flatten(readJson(issuesFile), "--issues");
            const commentsFile = flags.get("comments");
            const comments = commentsFile ? flatten(readJson(commentsFile), "--comments") : [];
            run = () => importGithub(app.ctx, ws, team, repo, issues, comments, !yes);
        }
        const report = yes ? app.db.tx(run) : app.db.rollback(run);
        if (yes)
            app.db.tx(() =>
                app.db.run(
                    "INSERT INTO audit (workspace_id, actor, action, target, detail, created_at) VALUES ($w, 'operator', 'import', $s, $d, $now)",
                    {
                        w: ws.id,
                        s: source,
                        d: JSON.stringify({ issues: report.issues, comments: report.comments }),
                        now: Date.now(),
                    },
                ),
            );
        io.out(`${JSON.stringify(report, null, 2)}\n`);
        if (report.refused.length > 0) {
            for (const r of report.refused) io.err(`REFUSED: ${r}\n`);
            io.err(
                "Dry run: nothing was changed, and the import would stop at the refusals above.\n",
            );
            return 1;
        }
        io.err(
            yes
                ? `Imported into ${slug}. Nobody got an account or a role.\n`
                : "Dry run: nothing was changed. Rerun with --yes to import.\n",
        );
        return 0;
    } finally {
        app.db.close();
    }
}

export async function main(argv: string[], io: Io): Promise<number> {
    const [command, ...rest] = argv;
    const { positional, flags } = parseArgs(rest);
    try {
        switch (command) {
            case undefined:
            case "help":
            case "--help":
            case "-h":
                io.out(HELP);
                return 0;
            case "--version":
            case "version":
                io.out(`${VERSION}\n`);
                return 0;
            case "serve":
                return await serve(io);
            case "openapi":
                io.out(`${JSON.stringify(buildOpenApi(), null, 2)}\n`);
                return 0;
            case "ops":
                for (const [name, op] of COMMANDS)
                    io.out(
                        `${name.padEnd(22)}${op.summary}${isChange(op) ? "" : " (read-only)"}\n`,
                    );
                return 0;
            case "mcp": {
                const workspace = flags.get("workspace") ?? io.env.ISSUEFOLD_WORKSPACE;
                if (!workspace)
                    throw new ConfigError(
                        "usage: issuefold mcp --workspace SLUG (or set ISSUEFOLD_WORKSPACE)",
                    );
                // Without a server and a token, the local database is read as the operator, who
                // sees and may change everything: only when someone asks for that by name.
                if (!io.env.ISSUEFOLD_URL && flags.get("operator") !== "true")
                    throw new ConfigError(
                        "issuefold mcp acts as an API token's user: set ISSUEFOLD_URL and ISSUEFOLD_TOKEN. To give the client the whole local database as the operator instead, pass --operator.",
                    );
                const { client: c, close } = client(io);
                try {
                    await serveStdio(
                        new McpServer(c, workspace),
                        io.stdin ?? process.stdin,
                        io.stdout ?? process.stdout,
                    );
                } finally {
                    close();
                }
                return 0;
            }
            case "backup": {
                const file = positional[0];
                if (!file) throw new ConfigError("usage: issuefold backup FILE");
                const db = new Db(dbPath(io.env));
                try {
                    const r = backup(db, file);
                    io.out(`Backed up to ${r.file} (${r.bytes} bytes)\n`);
                } finally {
                    db.close();
                }
                return 0;
            }
            case "restore": {
                const file = positional[0];
                if (!file) throw new ConfigError("usage: issuefold restore FILE [--yes]");
                const summary = inspect(file);
                io.out(`${file} holds ${JSON.stringify(summary)}\n`);
                if (flags.get("yes") !== "true") {
                    io.err(
                        "Dry run: nothing was changed. Rerun with --yes to replace the database with it.\n",
                    );
                    return 0;
                }
                mkdirSync(loadConfig(io.env).dataDir, { recursive: true, mode: 0o700 });
                const r = restore(dbPath(io.env), file, Date.now(), (path) => new Db(path));
                io.out(
                    `Restored.${r.saved ? ` The previous database is saved as ${r.saved}` : ""}\n`,
                );
                return 0;
            }
            case "import":
                return await runImport(positional[0], flags, io);
            default: {
                const op = COMMANDS.get(command);
                if (op === undefined) {
                    io.err(`unknown command ${command}; see issuefold help\n`);
                    return 2;
                }
                return await runOperation(op, flags, io);
            }
        }
    } catch (err) {
        if (
            err instanceof ConfigError ||
            err instanceof ImportError ||
            err instanceof BackupError
        ) {
            io.err(`${err.message}\n`);
            return 1;
        }
        throw err;
    }
}
