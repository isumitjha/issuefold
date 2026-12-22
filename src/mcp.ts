import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { type CallResult, validate } from "./api.ts";
import type { Client } from "./client.ts";
import { ApiError } from "./errors.ts";
import { isChange, OPERATIONS, type Operation } from "./operations.ts";
import { VERSION } from "./version.ts";

// An MCP server, over stdio (newline-delimited JSON-RPC 2.0) or over HTTP at /mcp. Its tools
// are the API operations marked for agents, for one workspace. Each call goes through the same
// API, with the same scopes and team limits, as any other client. Tools that change something
// are dry runs unless the call says `dryRun: false`.

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export const toolName = (op: Operation) => op.name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

const TOOLS = OPERATIONS.filter((op) => op.mcp === true);

const INSTRUCTIONS = `issuefold is an issue tracker. To find work, call list_issues with agentReady=true, claimed=false and open=true. Read an issue with get_issue: its acceptance criteria say what done means. Take it with claim_issue (only one caller wins; if you get a conflict, pick another issue). A claim lasts while you keep working on the issue: every update or comment renews it, and so does calling claim_issue again; after the team's claim time without any, it is released for others. While working, record the branch and pull request with update_issue and post progress with add_comment. Finish with close_issue, or give the issue back with release_issue and a comment saying why. Every tool that changes something is a dry run unless you pass dryRun: false.`;

function inputSchema(op: Operation) {
    const properties: Record<string, unknown> = {};
    const params = op.params.filter((p) => p.name !== "workspace");
    for (const p of params) {
        const type =
            p.type === "string[]" ? { type: "array", items: { type: "string" } } : { type: p.type };
        properties[p.name] = {
            ...type,
            description: p.description,
            ...(p.enum ? { enum: [...p.enum] } : {}),
        };
    }
    if (isChange(op)) {
        properties.dryRun = {
            type: "boolean",
            default: true,
            description:
                "Show what would happen without changing anything. Set false to make the change.",
        };
    }
    return {
        type: "object",
        properties,
        required: params.filter((p) => p.required).map((p) => p.name),
        additionalProperties: false,
    };
}

export type Message = {
    jsonrpc?: string;
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
};

export class McpServer {
    private readonly client: Client;
    private readonly workspace: string;

    constructor(client: Client, workspace: string) {
        this.client = client;
        this.workspace = workspace;
    }

    tools() {
        return TOOLS.map((op) => ({
            name: toolName(op),
            description: `${op.summary}.${isChange(op) ? " A dry run unless dryRun is false." : ""} Needs the ${op.access} scope${op.orClaim ? " (or claim, on issues you claimed)" : ""}.`,
            inputSchema: inputSchema(op),
            annotations: { readOnlyHint: !isChange(op), destructiveHint: false },
        }));
    }

    /** Answers one JSON-RPC message; null for notifications, which get no answer. */
    async handle(msg: Message): Promise<Record<string, unknown> | null> {
        const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id ?? null, result });
        const error = (code: number, message: string) => ({
            jsonrpc: "2.0",
            id: msg.id ?? null,
            error: { code, message },
        });
        if (msg.id === undefined) return null;
        switch (msg.method) {
            case "initialize": {
                const asked = String(msg.params?.protocolVersion ?? "");
                return reply({
                    protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
                    capabilities: { tools: {} },
                    serverInfo: { name: "issuefold", version: VERSION },
                    instructions: INSTRUCTIONS,
                });
            }
            case "ping":
                return reply({});
            case "tools/list":
                return reply({ tools: this.tools() });
            case "tools/call": {
                const name = String(msg.params?.name ?? "");
                const op = TOOLS.find((o) => toolName(o) === name);
                if (op === undefined) return error(-32602, `unknown tool ${name}`);
                const given = msg.params?.arguments;
                if (
                    given !== undefined &&
                    (typeof given !== "object" || given === null || Array.isArray(given))
                )
                    return error(-32602, "arguments must be an object");
                const args: Record<string, unknown> = {
                    ...(given as Record<string, unknown> | undefined),
                };
                if ("workspace" in args) return error(-32602, "the workspace is set by the server");
                args.workspace = this.workspace;
                if (isChange(op)) args.dryRun = args.dryRun !== false;
                let r: CallResult;
                try {
                    // Unknown names, types and enums are refused before a client builds a request.
                    validate(op, args, false);
                    r = await this.client.call(op.name, args);
                } catch (err) {
                    if (!(err instanceof ApiError)) throw err;
                    r = { status: err.status, data: { error: err.message } };
                }
                return reply({
                    content: [{ type: "text", text: JSON.stringify(r.data, null, 2) }],
                    isError: r.status >= 400,
                });
            }
            default:
                return error(-32601, `method not found: ${msg.method}`);
        }
    }
}

export const PARSE_ERROR = {
    jsonrpc: "2.0",
    id: null,
    error: { code: -32700, message: "parse error" },
};

export async function serveStdio(
    server: McpServer,
    input: Readable,
    output: Writable,
): Promise<void> {
    const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
    for await (const line of lines) {
        if (line.trim() === "") continue;
        let msg: Message;
        try {
            msg = JSON.parse(line);
        } catch {
            output.write(`${JSON.stringify(PARSE_ERROR)}\n`);
            continue;
        }
        const answer = await server.handle(msg).catch((err: unknown) => ({
            jsonrpc: "2.0",
            id: msg.id ?? null,
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
        }));
        if (answer !== null) output.write(`${JSON.stringify(answer)}\n`);
    }
}
