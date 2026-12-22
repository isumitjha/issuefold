import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { HttpClient, LocalClient } from "../src/client.ts";
import { McpServer, serveStdio } from "../src/mcp.ts";
import { buildOpenApi } from "../src/openapi.ts";
import { OPERATIONS } from "../src/operations.ts";
import { VERSION } from "../src/version.ts";
import { ANON, BASE, Browser, OPERATOR, world } from "./helpers.ts";

const W = { workspace: "acme" };
const READY = { agentReady: true, acceptance: "- [ ] works" };

describe("the OpenAPI contract", () => {
    it("is the committed openapi.json, generated from the operations table", () => {
        const committed = JSON.parse(
            readFileSync(new URL("../openapi.json", import.meta.url), "utf8"),
        );
        expect(committed).toEqual(buildOpenApi());
    });

    it("describes every operation the API answers, and nothing else", () => {
        const w = world();
        const doc = buildOpenApi() as {
            paths: Record<string, Record<string, { operationId: string }>>;
        };
        const documented = Object.entries(doc.paths).flatMap(([path, ops]) =>
            Object.entries(ops).map(
                ([method, o]) => `${method.toUpperCase()} ${path} ${o.operationId}`,
            ),
        );
        expect(documented.sort()).toEqual(
            OPERATIONS.map((o) => `${o.method} ${o.path} ${o.name}`).sort(),
        );
        for (const op of OPERATIONS) {
            const path = op.path.replace(/\{(\w+)\}/g, (_m, k: string) =>
                k === "workspace" ? "acme" : "1",
            );
            const found = w.app.api.match(op.method, path);
            expect(found === null || found === "method" ? null : found.op.name, path).toBe(op.name);
        }
    });

    it("reports the running version, read from package.json", async () => {
        const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
        expect(VERSION).toBe(pkg.version);
        const w = world();
        expect(w.call(ANON, "health").data).toEqual({
            status: "ok",
            name: "issuefold",
            version: VERSION,
        });
        const res = await new Browser(w.app).request("/api/health");
        expect(((await res.json()) as { version: string }).version).toBe(VERSION);
    });
});

/** Sends JSON-RPC requests to the HTTP MCP endpoint with a bearer token. */
async function mcpHttp(
    w: ReturnType<typeof world>,
    token: string,
    body: unknown,
    headers: Record<string, string> = {},
) {
    const res = await new Browser(w.app).request("/mcp", {
        method: "POST",
        headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...headers,
        },
        body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null };
}

describe("the MCP server", () => {
    it("offers the agent tools, binds the workspace, and makes changes dry runs by default", async () => {
        const w = world();
        const key = w.issue("ENG", "Tidy the logs", READY);
        const mcp = new McpServer(new LocalClient(w.app.api), "acme");
        const init = await mcp.handle({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-06-18" },
        });
        expect(init?.result).toMatchObject({
            protocolVersion: "2025-06-18",
            serverInfo: { name: "issuefold", version: VERSION },
        });
        expect(
            await mcp.handle({ jsonrpc: "2.0", method: "notifications/initialized" }),
        ).toBeNull();
        const tools = mcp.tools();
        expect(tools.map((t) => t.name).sort()).toEqual([
            "add_comment",
            "add_relation",
            "claim_issue",
            "close_issue",
            "create_issue",
            "get_issue",
            "get_workspace",
            "list_agent_work",
            "list_cycles",
            "list_issues",
            "list_projects",
            "list_teams",
            "list_templates",
            "release_issue",
            "search_issues",
            "update_issue",
        ]);
        expect(JSON.stringify(tools)).not.toContain('"workspace"');
        const call = (name: string, args: Record<string, unknown>) =>
            mcp.handle({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: { name, arguments: args },
            }) as Promise<{
                result: { content: { text: string }[]; isError: boolean };
            }>;
        const dry = await call("close_issue", { issue: key });
        expect(JSON.parse(dry.result.content[0]?.text as string)).toMatchObject({
            dryRun: true,
            result: { issue: { state: { name: "Done" } } },
        });
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: key }).data.issue.state.name).toBe(
            "Todo",
        );
        await call("close_issue", { issue: key, dryRun: false });
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: key }).data.issue.state.name).toBe(
            "Done",
        );
        expect((await call("get_issue", { issue: "ENG-99" })).result.isError).toBe(true);
        expect(
            await mcp.handle({
                jsonrpc: "2.0",
                id: 3,
                method: "tools/call",
                params: { name: "get_issue", arguments: { workspace: "other", issue: key } },
            }),
        ).toMatchObject({ error: { code: -32602 } });
        expect(
            await mcp.handle({
                jsonrpc: "2.0",
                id: 4,
                method: "tools/call",
                params: { name: "create_token", arguments: {} },
            }),
        ).toMatchObject({ error: { code: -32602 } });
    });

    it("serves the same tools over HTTP, with each token's scopes and teams", async () => {
        const w = world();
        const pub = w.issue("ENG", "Public task", READY);
        const secret = w.issue("SEC", "Private task", READY);
        const bot = w.token("bot1", ["read", "comment", "claim"]);
        const list = await mcpHttp(w, bot.token, {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "list_issues", arguments: { agentReady: true, claimed: false } },
        });
        expect(list.status).toBe(200);
        const issues = JSON.parse(list.data.result.content[0].text).issues.map(
            (i: { key: string }) => i.key,
        );
        expect(issues).toEqual([pub]);
        const claim = await mcpHttp(w, bot.token, {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "claim_issue", arguments: { issue: pub, dryRun: false } },
        });
        expect(JSON.parse(claim.data.result.content[0].text).issue.claimedBy).toBe("bot1");
        const hidden = await mcpHttp(w, bot.token, {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "claim_issue", arguments: { issue: secret, dryRun: false } },
        });
        expect(hidden.data.result.isError).toBe(true);
        const write = await mcpHttp(w, bot.token, {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "create_issue", arguments: { team: "ENG", title: "x", dryRun: false } },
        });
        expect(JSON.parse(write.data.result.content[0].text).error).toBe(
            "this token does not have the write scope",
        );
        // Notifications get 202 and no body; other methods, bad tokens and other sites are refused.
        expect(
            (await mcpHttp(w, bot.token, { jsonrpc: "2.0", method: "notifications/initialized" }))
                .status,
        ).toBe(202);
        expect(
            (await mcpHttp(w, "ifd_wrong", { jsonrpc: "2.0", id: 5, method: "ping" })).status,
        ).toBe(401);
        expect(
            (
                await mcpHttp(
                    w,
                    bot.token,
                    { jsonrpc: "2.0", id: 6, method: "ping" },
                    { origin: "https://evil.example" },
                )
            ).status,
        ).toBe(403);
        expect(
            (await mcpHttp(w, bot.token, [{ jsonrpc: "2.0", id: 7, method: "ping" }])).status,
        ).toBe(400);
        expect((await new Browser(w.app).request("/mcp")).status).toBe(405);
    });

    it("won't serve the local database as the operator over stdio unless asked to", async () => {
        const dir = mkdtempSync(join(tmpdir(), "issuefold-mcp-"));
        const err: string[] = [];
        const env = { ISSUEFOLD_DATA_DIR: dir };
        const quiet = { env, out: () => {}, err: (t: string) => err.push(t) };
        await main(
            [
                "create-workspace",
                "--slug",
                "acme",
                "--name",
                "Acme",
                "--admin-email",
                "ada@example.com",
                "--yes",
            ],
            quiet,
        );
        const input = new PassThrough();
        const output = new PassThrough();
        const lines: string[] = [];
        output.on("data", (d: Buffer) => lines.push(...d.toString().split("\n").filter(Boolean)));
        const io = { ...quiet, stdin: input, stdout: output };
        input.end('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n');
        expect(await main(["mcp", "--workspace", "acme"], io)).toBe(1);
        expect(err.join("")).toContain("set ISSUEFOLD_URL and ISSUEFOLD_TOKEN");
        expect(lines).toEqual([]);
        expect(await main(["mcp", "--workspace", "acme", "--operator"], io)).toBe(0);
        expect(JSON.parse(lines[0] as string).result.tools.length).toBeGreaterThan(10);
    });

    it("speaks newline-delimited JSON-RPC on stdio", async () => {
        const w = world();
        const input = new PassThrough();
        const output = new PassThrough();
        const lines: string[] = [];
        output.on("data", (d: Buffer) => lines.push(...d.toString().split("\n").filter(Boolean)));
        const done = serveStdio(new McpServer(new LocalClient(w.app.api), "acme"), input, output);
        input.write('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\nnot json\n');
        input.end();
        await done;
        expect(JSON.parse(lines[0] as string).result.tools.length).toBeGreaterThan(10);
        expect(JSON.parse(lines[1] as string).error.code).toBe(-32700);
    });
});

describe("the HTTP client and the CLI", () => {
    it("call a server with a token, as the token's user", async () => {
        const w = world();
        const key = w.issue("ENG", "Remote");
        const ben = w.token("ben", ["read", "write"]);
        const fetcher = (url: URL, init: RequestInit) =>
            w.app.web.handle(new Request(url, init), "192.0.2.1");
        const client = new HttpClient(BASE, ben.token, fetcher);
        const r = await client.call(
            "updateIssue",
            { ...W, issue: key, priority: "urgent", dryRun: "false" },
            true,
        );
        expect(r.status, JSON.stringify(r.data)).toBe(200);
        expect(r.data).toMatchObject({ issue: { priority: "urgent" } });
        expect((await client.call("listAudit", W)).status).toBe(403);
    });

    it("prints help and the version, lists operations, and runs changes only with --yes", async () => {
        const dir = mkdtempSync(join(tmpdir(), "issuefold-cli-"));
        const out: string[] = [];
        const err: string[] = [];
        const io = {
            env: { ISSUEFOLD_DATA_DIR: dir },
            out: (t: string) => out.push(t),
            err: (t: string) => err.push(t),
        };
        expect(await main(["--version"], io)).toBe(0);
        expect(out.pop()).toBe(`${VERSION}\n`);
        await main(["help"], io);
        expect(out.pop()).toContain("issuefold serve");
        await main(["ops"], io);
        expect(out.join("")).toContain("claim-issue");
        out.length = 0;
        expect(
            await main(
                [
                    "create-workspace",
                    "--slug",
                    "acme",
                    "--name",
                    "Acme",
                    "--admin-email",
                    "ada@example.com",
                ],
                io,
            ),
        ).toBe(0);
        expect(err.pop()).toContain("Dry run");
        expect(
            await main(
                [
                    "create-workspace",
                    "--slug",
                    "acme",
                    "--name",
                    "Acme",
                    "--admin-email",
                    "ada@example.com",
                    "--yes",
                ],
                io,
            ),
        ).toBe(0);
        expect(JSON.parse(out.pop() as string).setupUrl).toMatch(
            /^http:\/\/localhost:8080\/acme\/invite\?token=/,
        );
        expect(await main(["get-issue", "--workspace", "acme", "--issue", "ENG-1"], io)).toBe(1);
        expect(await main(["frobnicate"], io)).toBe(2);
        expect(await main(["mcp"], io)).toBe(1);
        expect(await main(["openapi"], io)).toBe(0);
        expect(JSON.parse(out.pop() as string)).toEqual(buildOpenApi());
    });
});

describe("arguments that would change a request's path", () => {
    // new URL() resolves dot segments away; the others could split a segment or decode into one.
    const UNSAFE = ["..", ".", "a/b", "a\\b", "%2e%2e", "%2f"];
    /** HTTP clients that record what they would send. */
    function recording() {
        const sent: string[] = [];
        const client = (base = BASE) =>
            new HttpClient(base, "if_token", async (url, init) => {
                sent.push(`${init.method} ${url.pathname}`);
                return new Response("{}");
            });
        return { sent, client };
    }
    const callTool = async (mcp: McpServer, name: string, args: Record<string, unknown>) =>
        (
            (await mcp.handle({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name, arguments: args },
            })) as { result: { isError: boolean } }
        ).result.isError;

    it("are refused by the HTTP client before anything is sent", async () => {
        const { sent, client } = recording();
        const http = client();
        for (const value of UNSAFE) {
            expect((await http.call("listTeams", { workspace: value })).status, value).toBe(400);
            expect((await http.call("getIssue", { ...W, issue: value })).status, value).toBe(400);
        }
        expect(sent).toEqual([]);
        await http.call("getIssue", { ...W, issue: "ENG-1" });
        await client(`${BASE}/tracker/`).call("getIssue", { ...W, issue: "ENG-1" });
        expect(sent).toEqual([
            "GET /api/workspaces/acme/issues/ENG-1",
            "GET /tracker/api/workspaces/acme/issues/ENG-1",
        ]);
    });

    it("are checked by the MCP server, with unknown names, types and enums", async () => {
        const { sent, client } = recording();
        // close_issue for issue "." would otherwise POST to /api/workspaces/acme/issues/close.
        const remote = new McpServer(client(), "acme");
        expect(await callTool(remote, "close_issue", { issue: "." })).toBe(true);
        expect(sent).toEqual([]);
        const called: string[] = [];
        const mcp = new McpServer(
            {
                call: async (op: string) => {
                    called.push(op);
                    return { status: 200, data: {} };
                },
            },
            "acme",
        );
        expect(await callTool(mcp, "list_issues", { bogus: "1" })).toBe(true);
        expect(await callTool(mcp, "get_issue", { issue: 12 })).toBe(true);
        expect(await callTool(mcp, "update_issue", { issue: "ENG-1", priority: "asap" })).toBe(
            true,
        );
        expect(called).toEqual([]);
        expect(await callTool(mcp, "list_issues", {})).toBe(false);
        expect(called).toEqual(["listIssues"]);
    });
});
