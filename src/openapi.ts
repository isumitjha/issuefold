import {
    isChange,
    OPERATIONS,
    type Param,
    PRIORITIES,
    PROJECT_STATUSES,
    ROLES,
    SCOPES,
    STATE_TYPES,
} from "./operations.ts";

// openapi.json is generated from the operations table (`issuefold openapi`), and a test checks
// that the committed file matches.

type Schema = Record<string, unknown>;

const str = { type: "string" };
const int = { type: "integer" };
const bool = { type: "boolean" };
const nullable = (s: Schema) => ({ ...s, nullable: true });
const time = { type: "string", format: "date-time" };
const day = { type: "string", format: "date" };
const md = { type: "string", description: "Markdown" };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const arr = (item: Schema) => ({ type: "array", items: item });
const enumOf = (values: readonly string[]) => ({ type: "string", enum: [...values] });
const obj = (properties: Record<string, Schema>, required = Object.keys(properties)): Schema => ({
    type: "object",
    properties,
    required,
});
const list = (key: string, item: Schema, extra: Record<string, Schema> = {}) =>
    obj({ [key]: arr(item), ...extra });
const progress = obj({ issues: int, started: int, done: int, canceled: int });
const state = obj({ name: str, type: enumOf(STATE_TYPES) });

const SCHEMAS: Record<string, Schema> = {
    Error: obj({ error: str }),
    Health: obj({ status: str, name: str, version: str }),
    Workspace: obj({ slug: str, name: str, url: str }),
    WorkspaceList: list("workspaces", ref("Workspace")),
    Member: obj({
        handle: str,
        name: str,
        kind: enumOf(["person", "agent"]),
        role: enumOf(ROLES),
        email: nullable({ type: "string", description: "Shown to admins and to the member" }),
        disabled: bool,
        hasPassword: bool,
    }),
    WorkspaceCreated: obj({
        workspace: ref("Workspace"),
        admin: ref("Member"),
        setupUrl: { type: "string", description: "One-time link for the admin to set a password" },
    }),
    WorkspaceView: obj({
        workspace: ref("Workspace"),
        viewer: obj({
            handle: str,
            name: str,
            kind: str,
            role: str,
            email: nullable(str),
            scopes: arr(enumOf(SCOPES)),
            via: enumOf(["session", "token", "operator"]),
        }),
        teams: arr(obj({ key: str, name: str, private: bool })),
    }),
    MemberList: list("members", ref("Member")),
    MemberResult: obj({ member: ref("Member") }),
    Invited: obj({
        member: ref("Member"),
        url: { type: "string", description: "One-time link to set a password, valid 7 days" },
    }),
    Token: obj({
        id: int,
        label: str,
        user: str,
        scopes: arr(enumOf(SCOPES)),
        teams: nullable(arr(str)),
        createdAt: time,
        expiresAt: nullable(time),
        lastUsedAt: nullable(time),
    }),
    TokenList: list("tokens", ref("Token")),
    TokenCreated: {
        allOf: [ref("Token"), obj({ token: { type: "string", description: "Shown once" } })],
    },
    AuditList: list(
        "entries",
        obj({
            id: int,
            actor: str,
            action: str,
            target: str,
            detail: { type: "object" },
            ip: nullable(str),
            at: time,
        }),
    ),
    Team: obj({
        key: str,
        name: str,
        private: bool,
        members: arr(str),
        states: arr(obj({ name: str, type: enumOf(STATE_TYPES), position: int, issues: int })),
        cycles: nullable(obj({ weeks: int, start: nullable(day) })),
        claimHours: { type: "integer", description: "0: claims never expire" },
    }),
    TeamList: list("teams", ref("Team")),
    TeamResult: obj({ team: ref("Team") }),
    Template: obj({
        name: str,
        description: md,
        acceptance: md,
        priority: enumOf(PRIORITIES),
        labels: arr(str),
        agentReady: bool,
    }),
    TemplateList: list("templates", ref("Template")),
    TemplateResult: obj({ template: ref("Template") }),
    Label: obj({ name: str, color: str, issues: int }),
    LabelList: list("labels", ref("Label")),
    LabelResult: obj({ label: ref("Label") }),
    Issue: obj({
        key: str,
        team: str,
        number: int,
        title: str,
        description: md,
        state,
        priority: enumOf(PRIORITIES),
        estimate: nullable(int),
        assignee: nullable(str),
        creator: nullable(str),
        labels: arr(str),
        dueDate: nullable(day),
        parent: nullable(str),
        project: nullable(obj({ id: int, name: str })),
        milestone: nullable(str),
        cycle: nullable(int),
        agentReady: bool,
        acceptance: md,
        claimedBy: nullable(str),
        claimedAt: nullable(time),
        claimExpiresAt: nullable({
            type: "string",
            format: "date-time",
            description: "When the claim is released unless its agent updates the issue",
        }),
        staleClaim: nullable({
            type: "string",
            description: "Whose claim went stale and was released, until it is claimed again",
        }),
        branch: nullable(str),
        prUrl: nullable(str),
        url: str,
        createdAt: time,
        updatedAt: time,
        startedAt: nullable(time),
        completedAt: nullable(time),
        canceledAt: nullable(time),
    }),
    IssueList: list("issues", ref("Issue"), { hasMore: bool }),
    IssueResult: obj({ issue: ref("Issue") }),
    SearchResult: list(
        "results",
        obj({
            issue: ref("Issue"),
            snippet: { type: "string", description: "Matched words between ** marks" },
        }),
    ),
    IssueDetail: obj({
        issue: ref("Issue"),
        subIssues: arr(ref("Issue")),
        relations: arr(
            obj({
                id: int,
                type: enumOf(["blocks", "blocked_by", "duplicates", "duplicated_by", "related"]),
                issue: obj({ key: str, title: str, state }),
            }),
        ),
        comments: arr(obj({ id: int, author: str, agent: bool, body: md, createdAt: time })),
        history: arr(obj({ actor: str, kind: str, detail: { type: "object" }, at: time })),
        links: arr(
            obj({
                kind: enumOf(["branch", "pr"]),
                repo: str,
                ref: str,
                title: str,
                url: str,
                state: enumOf(["open", "merged", "closed", "deleted"]),
                author: nullable(str),
                updatedAt: time,
            }),
        ),
    }),
    CommentResult: obj({ comment: obj({ id: int, author: str, body: md, createdAt: time }) }),
    Project: obj({
        id: int,
        name: str,
        description: md,
        status: enumOf(PROJECT_STATUSES),
        lead: nullable(str),
        targetDate: nullable(day),
        url: str,
        progress,
        milestones: arr(obj({ name: str, targetDate: nullable(day), progress })),
        updatedAt: time,
    }),
    ProjectList: list("projects", ref("Project")),
    ProjectResult: obj({ project: ref("Project") }),
    ProjectDetail: obj({ project: ref("Project") }),
    CycleList: obj({
        team: str,
        cycles: arr(
            obj({
                number: int,
                startsOn: day,
                endsOn: { type: "string", format: "date", description: "First day after it" },
                status: enumOf(["completed", "current", "upcoming"]),
                issues: int,
                done: int,
                points: int,
                donePoints: int,
            }),
        ),
    }),
    View: obj({ id: int, name: str, filters: str, shared: bool, owner: str, mine: bool }),
    ViewList: list("views", ref("View")),
    ViewResult: obj({ view: ref("View") }),
    AgentWork: list(
        "agents",
        obj({
            handle: str,
            name: str,
            issues: arr(
                obj({
                    key: str,
                    title: str,
                    state,
                    claimedAt: nullable(time),
                    claimExpiresAt: nullable(time),
                    lastUpdate: nullable(time),
                    branch: nullable(str),
                    pr: nullable(obj({ url: str, state: str })),
                }),
            ),
        }),
    ),
    Repo: obj({
        id: int,
        fullName: str,
        teams: nullable(arr(str)),
        onOpen: enumOf(["started", "none"]),
        onMerge: enumOf(["done", "none"]),
        webhookUrl: str,
        lastDeliveryAt: nullable(time),
    }),
    RepoList: list("repos", ref("Repo")),
    RepoResult: obj({ repo: ref("Repo") }),
    RepoCreated: obj({
        repo: ref("Repo"),
        secret: { type: "string", description: "The webhook secret; shown once" },
    }),
    Removed: obj({ removed: int }),
};

function schemaOf(p: Param): Schema {
    const base: Schema = p.type === "string[]" ? arr(str) : { type: p.type };
    if (p.enum) base.enum = [...p.enum];
    if (p.type === "string" && p.max !== undefined) base.maxLength = p.max;
    if (p.type === "integer" && p.max !== undefined) base.maximum = p.max;
    if (p.type === "integer" && p.min !== undefined) base.minimum = p.min;
    return base;
}

const ERRORS = {
    "400": "Invalid parameters",
    "401": "Sign in first, or send an API token",
    "403": "Not allowed: the role or the token's scopes don't permit it",
    "404": "Not found (private teams and their issues look missing to people who can't see them)",
    "409": "Conflicts with the current state, such as an issue another agent claimed first",
    "429": "Rate limited; see Retry-After",
};

export function buildOpenApi(serverUrl = "http://localhost:8080"): Record<string, unknown> {
    const paths: Record<string, Record<string, unknown>> = {};
    for (const op of OPERATIONS) {
        const body = op.params.filter((p) => p.in === "body");
        const change = isChange(op);
        const parameters: Schema[] = op.params
            .filter((p) => p.in !== "body")
            .map((p) => ({
                name: p.name,
                in: p.in,
                required: p.required,
                description: p.description,
                schema: schemaOf(p),
            }));
        if (change) {
            parameters.push({
                name: "dryRun",
                in: "query",
                required: false,
                description:
                    "Validate and run the change, then undo it; the answer is { dryRun: true, result }",
                schema: bool,
            });
        }
        const responses: Record<string, unknown> = {
            [change && /^(create|add|invite|link)/.test(op.name) ? "201" : "200"]: {
                description: "OK",
                content: { "application/json": { schema: ref(op.result) } },
            },
        };
        for (const [code, description] of Object.entries(ERRORS)) {
            responses[code] = {
                description,
                content: { "application/json": { schema: ref("Error") } },
            };
        }
        const access =
            op.access === "public"
                ? "Anyone."
                : op.access === "operator"
                  ? "The issuefold CLI on the server only."
                  : `Needs the ${op.access} scope${op.orClaim ? " (or claim, on issues the caller claimed)" : ""}.${op.sessionOnly ? " Not with an API token: a browser session or the CLI on the server." : ""}`;
        const entry: Record<string, unknown> = {
            operationId: op.name,
            summary: op.summary,
            description: access,
            parameters,
            responses,
        };
        if (body.length > 0) {
            entry.requestBody = {
                required: body.some((p) => p.required),
                content: {
                    "application/json": {
                        schema: {
                            type: "object",
                            additionalProperties: false,
                            properties: Object.fromEntries(
                                [
                                    ...body,
                                    ...(change
                                        ? [{ name: "dryRun", type: "boolean" } as Param]
                                        : []),
                                ].map((p) => [
                                    p.name,
                                    {
                                        ...schemaOf(p),
                                        ...(p.description ? { description: p.description } : {}),
                                    },
                                ]),
                            ),
                            required: body.filter((p) => p.required).map((p) => p.name),
                        },
                    },
                },
            };
        }
        if (op.access !== "public" && op.access !== "operator")
            entry.security = op.sessionOnly ? [{ session: [] }] : [{ bearer: [] }, { session: [] }];
        paths[op.path] = { ...paths[op.path], [op.method.toLowerCase()]: entry };
    }
    return {
        openapi: "3.0.3",
        info: {
            title: "issuefold API",
            // The API contract's own version, separate from the package's.
            version: "1",
            description:
                "The API behind every issuefold page, the CLI and the MCP server. Send an API token as `Authorization: Bearer ifd_…`; a token has scopes (read, comment, claim, write, admin) and may be limited to some teams. Every change accepts `dryRun`. The MCP server is at POST /mcp (Streamable HTTP, JSON responses, same tokens); GitHub webhooks go to POST /hooks/github/{repo}.",
            license: { name: "AGPL-3.0-only" },
        },
        servers: [{ url: serverUrl }],
        paths,
        components: {
            schemas: SCHEMAS,
            securitySchemes: {
                bearer: { type: "http", scheme: "bearer", description: "An API token (ifd_…)" },
                session: {
                    type: "apiKey",
                    in: "header",
                    name: "x-csrf-token",
                    description: "A browser session cookie plus the page's CSRF token",
                },
            },
        },
    };
}
