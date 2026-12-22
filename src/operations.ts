// Every API operation, in one table. The HTTP router, openapi.json, the CLI's commands and the
// MCP server's tools are all built from it, so none of them can drift from the others.

export type Method = "GET" | "POST" | "PATCH" | "DELETE";
export type ParamType = "string" | "integer" | "boolean" | "string[]";

export interface Param {
    name: string;
    in: "path" | "query" | "body";
    type: ParamType;
    required: boolean;
    description: string;
    enum?: readonly string[];
    /** Longest string, or largest integer. */
    max?: number;
    min?: number;
}

/**
 * What a caller needs: nothing ("public"), the local CLI ("operator"), or a scope. People get
 * the scopes their role allows; API tokens get the scopes they were created with, never more
 * than their user's role allows.
 */
export type Access = "public" | "operator" | Scope;

export const SCOPES = ["read", "comment", "claim", "write", "admin"] as const;
export type Scope = (typeof SCOPES)[number];

export interface Operation<N extends string = string> {
    name: N;
    method: Method;
    path: string;
    summary: string;
    access: Access;
    params: Param[];
    /** The schema in openapi.json that describes a successful answer. */
    result: string;
    /** Needs a browser session or the local CLI, never an API token: it hands out credentials. */
    sessionOnly?: true;
    /** Offered as a tool by the MCP server. */
    mcp?: true;
    /** The claim scope is enough on issues the caller claimed (the handler checks which). */
    orClaim?: true;
}

const p = (
    name: string,
    type: ParamType,
    description: string,
    extra: Partial<Param> = {},
): Param => ({ name, in: "path", type, required: true, description, ...extra });
const q = (
    name: string,
    type: ParamType,
    description: string,
    extra: Partial<Param> = {},
): Param => ({ name, in: "query", type, required: false, description, ...extra });
const b = (
    name: string,
    type: ParamType,
    description: string,
    extra: Partial<Param> = {},
): Param => ({ name, in: "body", type, required: false, description, ...extra });
const req = { required: true };

function op<const N extends string>(
    name: N,
    method: Method,
    path: string,
    summary: string,
    access: Access,
    params: Param[],
    result: string,
    extra: { sessionOnly?: true; mcp?: true; orClaim?: true } = {},
): Operation<N> {
    return { name, method, path, summary, access, params, result, ...extra };
}

export const STATE_TYPES = ["backlog", "unstarted", "started", "done", "canceled"] as const;
export type StateType = (typeof STATE_TYPES)[number];
export const PRIORITIES = ["none", "urgent", "high", "medium", "low"] as const;
export const ROLES = ["admin", "member", "viewer"] as const;
export const RELATION_TYPES = ["blocks", "blocked_by", "duplicates", "related"] as const;
export const PROJECT_STATUSES = ["planned", "started", "paused", "completed", "canceled"] as const;

const WS = p("workspace", "string", "Workspace slug", { max: 40 });
const TEAM = p("team", "string", "Team key, such as ENG", { max: 7 });
const ISSUE = p("issue", "string", "Issue key, such as ENG-12", { max: 20 });
const USER = p("user", "string", "A member's handle", { max: 40 });
const PROJECT = p("project", "integer", "Project ID", { min: 1 });
const W = "/api/workspaces/{workspace}";
const I = `${W}/issues/{issue}`;

/** The fields people and agents set on an issue; createIssue and updateIssue share them. */
const ISSUE_FIELDS: Param[] = [
    b("description", "string", "Markdown", { max: 50_000 }),
    b("state", "string", "Name of one of the team's states, such as In Progress", { max: 40 }),
    b("priority", "string", "Priority", { enum: PRIORITIES }),
    b("estimate", "integer", "Estimate in points", { min: 0, max: 100 }),
    b("assignee", "string", 'Handle of the assignee; "me" for yourself, "" for nobody', {
        max: 40,
    }),
    b("labels", "string[]", "Label names; replaces the issue's labels"),
    b("dueDate", "string", "Due date, YYYY-MM-DD", { max: 10 }),
    b("parent", "string", "Key of the parent issue; makes this a sub-issue", { max: 20 }),
    b("project", "integer", "Project ID", { min: 0 }),
    b("milestone", "string", "Name of a milestone of the issue's project", { max: 80 }),
    b("cycle", "string", 'Cycle: "current", "next", a cycle number, or "" for none', {
        max: 10,
    }),
    b("agentReady", "boolean", "Whether an agent may claim it (needs acceptance criteria)"),
    b("acceptance", "string", "Acceptance criteria, in Markdown: what done means", {
        max: 20_000,
    }),
];

export const OPERATIONS = [
    op("health", "GET", "/api/health", "Server health and version", "public", [], "Health"),
    op(
        "listWorkspaces",
        "GET",
        "/api/workspaces",
        "List workspaces (local CLI only)",
        "operator",
        [],
        "WorkspaceList",
    ),
    op(
        "createWorkspace",
        "POST",
        "/api/workspaces",
        "Create a workspace and its first admin (local CLI only); prints the admin's setup link",
        "operator",
        [
            b("slug", "string", "Lower-case letters, digits and hyphens", { ...req, max: 40 }),
            b("name", "string", "Display name", { ...req, max: 80 }),
            b("adminEmail", "string", "Email address of the first admin", { ...req, max: 254 }),
            b("adminName", "string", "Name of the first admin", { max: 80 }),
        ],
        "WorkspaceCreated",
    ),
    op(
        "getWorkspace",
        "GET",
        W,
        "The workspace, who is asking, and the teams they can see",
        "read",
        [WS],
        "WorkspaceView",
        { mcp: true },
    ),
    op(
        "listMembers",
        "GET",
        `${W}/members`,
        "People and agents in the workspace",
        "read",
        [WS],
        "MemberList",
    ),
    op(
        "invitePerson",
        "POST",
        `${W}/members`,
        "Add a person; answers with a one-time link for them to set a password",
        "admin",
        [
            WS,
            b("email", "string", "Their email address (they sign in with it)", {
                ...req,
                max: 254,
            }),
            b("name", "string", "Their name", { ...req, max: 80 }),
            b("handle", "string", "Short name for mentions and filters", { max: 40 }),
            b("role", "string", "Role", { enum: ROLES }),
        ],
        "Invited",
        { sessionOnly: true },
    ),
    op(
        "updateMember",
        "PATCH",
        `${W}/members/{user}`,
        "Change a member's role or name, or disable them (ends their sessions and tokens)",
        "admin",
        [
            WS,
            USER,
            b("role", "string", "Role", { enum: ROLES }),
            b("name", "string", "Name", { max: 80 }),
            b("disabled", "boolean", "Whether they are disabled"),
        ],
        "MemberResult",
    ),
    op(
        "resetPassword",
        "POST",
        `${W}/members/{user}/reset`,
        "A new one-time link for a person to set their password; ends their sessions",
        "admin",
        [WS, USER],
        "Invited",
        { sessionOnly: true },
    ),
    op(
        "createAgent",
        "POST",
        `${W}/agents`,
        "Add an agent account; give it a token with createToken",
        "admin",
        [
            WS,
            b("handle", "string", "Short name, such as review-bot", { ...req, max: 40 }),
            b("name", "string", "Display name", { ...req, max: 80 }),
            b("teams", "string[]", "Keys of private teams it joins"),
        ],
        "MemberResult",
    ),
    op(
        "updateProfile",
        "PATCH",
        `${W}/me`,
        "Change your name or password",
        "read",
        [
            WS,
            b("name", "string", "Your name", { max: 80 }),
            b("password", "string", "A new password, at least 10 characters", { max: 200 }),
            b("currentPassword", "string", "Your current password, to change it", { max: 200 }),
        ],
        "MemberResult",
        { sessionOnly: true },
    ),
    op(
        "listTokens",
        "GET",
        `${W}/tokens`,
        "Your API tokens; admins see every token",
        "read",
        [WS],
        "TokenList",
        { sessionOnly: true },
    ),
    op(
        "createToken",
        "POST",
        `${W}/tokens`,
        "Create an API token, for yourself or (admins) for an agent; it is shown once",
        "read",
        [
            WS,
            b("label", "string", "What it is for", { ...req, max: 80 }),
            b("scopes", "string[]", "Any of read, comment, claim, write, admin", { ...req }),
            b("teams", "string[]", "Team keys it is limited to; leave out for every team"),
            b("user", "string", "Admins only: handle of the agent the token is for", {
                max: 40,
            }),
            b("expiresInDays", "integer", "Days until it stops working", { min: 1, max: 3650 }),
        ],
        "TokenCreated",
        { sessionOnly: true },
    ),
    op(
        "revokeToken",
        "DELETE",
        `${W}/tokens/{token}`,
        "Revoke an API token",
        "read",
        [WS, p("token", "integer", "Token ID", { min: 1 })],
        "Removed",
        { sessionOnly: true },
    ),
    op(
        "listAudit",
        "GET",
        `${W}/audit`,
        "The audit log: sign-ins, roles, tokens, teams, GitHub links, imports, deletions",
        "admin",
        [
            WS,
            q("limit", "integer", "How many, newest first", { min: 1, max: 500 }),
            q("before", "integer", "Entries older than this entry ID", { min: 1 }),
        ],
        "AuditList",
    ),
    op(
        "listTeams",
        "GET",
        `${W}/teams`,
        "Teams you can see, with their states",
        "read",
        [WS],
        "TeamList",
        { mcp: true },
    ),
    op(
        "createTeam",
        "POST",
        `${W}/teams`,
        "Create a team with the default states",
        "admin",
        [
            WS,
            b("key", "string", "2 to 7 letters and digits; issue keys start with it", {
                ...req,
                max: 7,
            }),
            b("name", "string", "Display name", { ...req, max: 80 }),
            b("private", "boolean", "Only members and admins see it"),
            b("members", "string[]", "Handles of its members"),
        ],
        "TeamResult",
    ),
    op(
        "updateTeam",
        "PATCH",
        `${W}/teams/{team}`,
        "Rename a team, make it private or public, or set its cycles and how long claims last",
        "admin",
        [
            WS,
            TEAM,
            b("name", "string", "Display name", { max: 80 }),
            b("private", "boolean", "Only members and admins see it"),
            b("cycleWeeks", "integer", "Cycle length in weeks; 0 turns cycles off", {
                min: 0,
                max: 8,
            }),
            b("cycleStart", "string", "First day of the first cycle, YYYY-MM-DD", { max: 10 }),
            b(
                "claimHours",
                "integer",
                "Hours a claim lasts without an update from its agent before it is released; 0 keeps claims",
                { min: 0, max: 720 },
            ),
        ],
        "TeamResult",
    ),
    op(
        "addTeamMember",
        "POST",
        `${W}/teams/{team}/members`,
        "Add a person or agent to a team",
        "admin",
        [WS, TEAM, b("user", "string", "Their handle", { ...req, max: 40 })],
        "TeamResult",
    ),
    op(
        "removeTeamMember",
        "DELETE",
        `${W}/teams/{team}/members/{user}`,
        "Remove a person or agent from a team",
        "admin",
        [WS, TEAM, USER],
        "TeamResult",
    ),
    op(
        "createState",
        "POST",
        `${W}/teams/{team}/states`,
        "Add a state to a team's workflow",
        "admin",
        [
            WS,
            TEAM,
            b("name", "string", "Name", { ...req, max: 40 }),
            b("type", "string", "What kind of state it is", { ...req, enum: STATE_TYPES }),
            b("position", "integer", "Place in the workflow, from 1", { min: 1, max: 100 }),
        ],
        "TeamResult",
    ),
    op(
        "updateState",
        "PATCH",
        `${W}/teams/{team}/states/{state}`,
        "Rename or move a state",
        "admin",
        [
            WS,
            TEAM,
            p("state", "string", "State name", { max: 40 }),
            b("name", "string", "New name", { max: 40 }),
            b("position", "integer", "Place in the workflow, from 1", { min: 1, max: 100 }),
        ],
        "TeamResult",
    ),
    op(
        "deleteState",
        "DELETE",
        `${W}/teams/{team}/states/{state}`,
        "Delete a state, moving its issues to another",
        "admin",
        [
            WS,
            TEAM,
            p("state", "string", "State name", { max: 40 }),
            b("moveTo", "string", "State its issues move to (needed if it has any)", {
                max: 40,
            }),
        ],
        "TeamResult",
    ),
    op("listLabels", "GET", `${W}/labels`, "Labels", "read", [WS], "LabelList"),
    op(
        "createLabel",
        "POST",
        `${W}/labels`,
        "Create a label",
        "write",
        [
            WS,
            b("name", "string", "Name", { ...req, max: 40 }),
            b("color", "string", "Colour, #rrggbb", { max: 7 }),
        ],
        "LabelResult",
    ),
    op(
        "deleteLabel",
        "DELETE",
        `${W}/labels/{label}`,
        "Delete a label",
        "admin",
        [WS, p("label", "string", "Label name", { max: 40 })],
        "Removed",
    ),
    op(
        "listTemplates",
        "GET",
        `${W}/teams/{team}/templates`,
        "A team's issue templates: what a new issue starts with",
        "read",
        [WS, TEAM],
        "TemplateList",
        { mcp: true },
    ),
    op(
        "createTemplate",
        "POST",
        `${W}/teams/{team}/templates`,
        "Add an issue template to a team",
        "admin",
        [
            WS,
            TEAM,
            b("name", "string", "Name, such as Bug report", { ...req, max: 80 }),
            b("description", "string", "Markdown", { max: 50_000 }),
            b("acceptance", "string", "Acceptance criteria, in Markdown", { max: 20_000 }),
            b("priority", "string", "Priority", { enum: PRIORITIES }),
            b("labels", "string[]", "Label names"),
            b("agentReady", "boolean", "New issues are agent-ready (needs acceptance criteria)"),
        ],
        "TemplateResult",
    ),
    op(
        "deleteTemplate",
        "DELETE",
        `${W}/teams/{team}/templates/{template}`,
        "Delete an issue template; issues made from it are not touched",
        "admin",
        [WS, TEAM, p("template", "string", "Template name", { max: 80 })],
        "Removed",
    ),
    op(
        "listIssues",
        "GET",
        `${W}/issues`,
        "List issues, filtered and sorted",
        "read",
        [
            WS,
            q("team", "string", "Team key", { max: 7 }),
            q("state", "string", "State name", { max: 40 }),
            q("stateType", "string[]", "State types: backlog, unstarted, started, done, canceled"),
            q("open", "boolean", "Only issues that are not done or canceled"),
            q("assignee", "string", 'Handle, "me", or "none"', { max: 40 }),
            q("label", "string", "Label name", { max: 40 }),
            q("priority", "string", "Priority", { enum: PRIORITIES }),
            q("project", "integer", "Project ID", { min: 1 }),
            q("cycle", "string", '"current", "next" or a cycle number (needs team)', {
                max: 10,
            }),
            q("parent", "string", "Key of the parent: its sub-issues", { max: 20 }),
            q("agentReady", "boolean", "Only issues an agent may claim, or only those it may not"),
            q("claimed", "boolean", "Only claimed, or only unclaimed, issues"),
            q("q", "string", "Full-text search in titles, descriptions and acceptance criteria", {
                max: 200,
            }),
            q("sort", "string", "Order", { enum: ["priority", "updated", "created", "due"] }),
            q("limit", "integer", "How many", { min: 1, max: 500 }),
            q("offset", "integer", "How many to skip", { min: 0 }),
        ],
        "IssueList",
        { mcp: true },
    ),
    op(
        "searchIssues",
        "GET",
        `${W}/search`,
        "Full-text search, best matches first, with a snippet of each",
        "read",
        [
            WS,
            q("q", "string", "Words to find; an issue key opens that issue", { ...req, max: 200 }),
            q("limit", "integer", "How many", { min: 1, max: 100 }),
        ],
        "SearchResult",
        { mcp: true },
    ),
    op(
        "createIssue",
        "POST",
        `${W}/issues`,
        "Create an issue",
        "write",
        [
            WS,
            b("team", "string", "Team key", { ...req, max: 7 }),
            b("title", "string", "Title", { ...req, max: 300 }),
            ...ISSUE_FIELDS,
            b(
                "template",
                "string",
                "Name of one of the team's templates: it fills in what this call does not set",
                { max: 80 },
            ),
        ],
        "IssueResult",
        { mcp: true },
    ),
    op(
        "getIssue",
        "GET",
        I,
        "An issue with its sub-issues, relations, comments, history and linked branches and PRs",
        "read",
        [WS, ISSUE],
        "IssueDetail",
        { mcp: true },
    ),
    op(
        "updateIssue",
        "PATCH",
        I,
        "Change an issue. With only the claim scope, an agent may change the state, branch and prUrl of issues it claimed",
        "write",
        [
            WS,
            ISSUE,
            b("title", "string", "Title", { max: 300 }),
            ...ISSUE_FIELDS,
            b("branch", "string", "The branch the work is on", { max: 250 }),
            b("prUrl", "string", "The pull request, https://…", { max: 500 }),
        ],
        "IssueResult",
        { mcp: true, orClaim: true },
    ),
    op("deleteIssue", "DELETE", I, "Delete an issue", "admin", [WS, ISSUE], "Removed"),
    op(
        "moveIssue",
        "POST",
        `${I}/move`,
        "Move an issue to another team: it gets a key there, and its old key keeps finding it",
        "write",
        [
            WS,
            ISSUE,
            b("team", "string", "Key of the team to move it to", { ...req, max: 7 }),
            b(
                "state",
                "string",
                "A state of that team; default: the one with the same name, or of the same type",
                { max: 40 },
            ),
        ],
        "IssueResult",
    ),
    op(
        "closeIssue",
        "POST",
        `${I}/close`,
        "Close an issue as done or canceled, with an optional comment",
        "write",
        [
            WS,
            ISSUE,
            b("reason", "string", "Done (the default) or canceled", {
                enum: ["done", "canceled"],
            }),
            b("comment", "string", "A closing comment, in Markdown", { max: 20_000 }),
        ],
        "IssueResult",
        { mcp: true, orClaim: true },
    ),
    op(
        "claimIssue",
        "POST",
        `${I}/claim`,
        "Claim an agent-ready issue: assigns it to you and starts it. Only one caller ever wins. Claiming it again renews the claim",
        "claim",
        [WS, ISSUE],
        "IssueResult",
        { mcp: true },
    ),
    op(
        "releaseIssue",
        "POST",
        `${I}/release`,
        "Give a claimed issue back, with an optional comment saying why",
        "claim",
        [WS, ISSUE, b("comment", "string", "Why, in Markdown", { max: 20_000 })],
        "IssueResult",
        { mcp: true },
    ),
    op(
        "addRelation",
        "POST",
        `${I}/relations`,
        "Relate two issues",
        "write",
        [
            WS,
            ISSUE,
            b("type", "string", "How this issue relates to the other", {
                ...req,
                enum: RELATION_TYPES,
            }),
            b("other", "string", "Key of the other issue", { ...req, max: 20 }),
        ],
        "IssueResult",
        { mcp: true },
    ),
    op(
        "removeRelation",
        "DELETE",
        `${I}/relations/{relation}`,
        "Remove a relation",
        "write",
        [WS, ISSUE, p("relation", "integer", "Relation ID", { min: 1 })],
        "IssueResult",
    ),
    op(
        "addComment",
        "POST",
        `${I}/comments`,
        "Comment on an issue",
        "comment",
        [WS, ISSUE, b("body", "string", "Markdown", { ...req, max: 20_000 })],
        "CommentResult",
        { mcp: true },
    ),
    op(
        "deleteComment",
        "DELETE",
        `${I}/comments/{comment}`,
        "Delete a comment (its author or an admin)",
        "comment",
        [WS, ISSUE, p("comment", "integer", "Comment ID", { min: 1 })],
        "Removed",
    ),
    op(
        "listProjects",
        "GET",
        `${W}/projects`,
        "Projects, with progress",
        "read",
        [WS],
        "ProjectList",
        { mcp: true },
    ),
    op(
        "createProject",
        "POST",
        `${W}/projects`,
        "Create a project",
        "write",
        [
            WS,
            b("name", "string", "Name", { ...req, max: 80 }),
            b("description", "string", "Markdown", { max: 20_000 }),
            b("status", "string", "Status", { enum: PROJECT_STATUSES }),
            b("lead", "string", "Handle of its lead", { max: 40 }),
            b("targetDate", "string", "Target date, YYYY-MM-DD", { max: 10 }),
        ],
        "ProjectResult",
    ),
    op(
        "getProject",
        "GET",
        `${W}/projects/{project}`,
        "A project with its milestones and issues",
        "read",
        [WS, PROJECT],
        "ProjectDetail",
    ),
    op(
        "updateProject",
        "PATCH",
        `${W}/projects/{project}`,
        "Change a project",
        "write",
        [
            WS,
            PROJECT,
            b("name", "string", "Name", { max: 80 }),
            b("description", "string", "Markdown", { max: 20_000 }),
            b("status", "string", "Status", { enum: PROJECT_STATUSES }),
            b("lead", "string", 'Handle of its lead, or "" for none', { max: 40 }),
            b("targetDate", "string", 'Target date, YYYY-MM-DD, or "" for none', { max: 10 }),
        ],
        "ProjectResult",
    ),
    op(
        "createMilestone",
        "POST",
        `${W}/projects/{project}/milestones`,
        "Add a milestone to a project",
        "write",
        [
            WS,
            PROJECT,
            b("name", "string", "Name", { ...req, max: 80 }),
            b("targetDate", "string", "Target date, YYYY-MM-DD", { max: 10 }),
        ],
        "ProjectResult",
    ),
    op(
        "listCycles",
        "GET",
        `${W}/teams/{team}/cycles`,
        "A team's cycles, with progress",
        "read",
        [WS, TEAM],
        "CycleList",
        { mcp: true },
    ),
    op(
        "listViews",
        "GET",
        `${W}/views`,
        "Your saved views and the shared ones",
        "read",
        [WS],
        "ViewList",
    ),
    op(
        "createView",
        "POST",
        `${W}/views`,
        "Save a filter as a view; sharing it needs the write scope",
        "read",
        [
            WS,
            b("name", "string", "Name", { ...req, max: 80 }),
            b("filters", "string", "The listIssues query string, such as team=ENG&open=true", {
                ...req,
                max: 1000,
            }),
            b("shared", "boolean", "Everyone in the workspace sees it"),
        ],
        "ViewResult",
    ),
    op(
        "deleteView",
        "DELETE",
        `${W}/views/{view}`,
        "Delete a saved view (its owner or an admin)",
        "read",
        [WS, p("view", "integer", "View ID", { min: 1 })],
        "Removed",
    ),
    op(
        "listAgentWork",
        "GET",
        `${W}/agents/work`,
        "What each agent is working on: claimed open issues, last update, branch and PR",
        "read",
        [WS, q("team", "string", "Only this team", { max: 7 })],
        "AgentWork",
        { mcp: true },
    ),
    op(
        "listRepos",
        "GET",
        `${W}/github/repos`,
        "Linked GitHub repositories",
        "admin",
        [WS],
        "RepoList",
    ),
    op(
        "linkRepo",
        "POST",
        `${W}/github/repos`,
        "Link a GitHub repository; answers with its webhook address and secret (shown once)",
        "admin",
        [
            WS,
            b("fullName", "string", "owner/name", { ...req, max: 140 }),
            b("teams", "string[]", "Only issues of these teams link; leave out for all"),
            b("onOpen", "string", "What an opened pull request does to its issues", {
                enum: ["started", "none"],
            }),
            b("onMerge", "string", "What a merged pull request does to its issues", {
                enum: ["done", "none"],
            }),
        ],
        "RepoCreated",
        { sessionOnly: true },
    ),
    op(
        "updateRepo",
        "PATCH",
        `${W}/github/repos/{repo}`,
        "Change what a linked repository does",
        "admin",
        [
            WS,
            p("repo", "integer", "Linked repository ID", { min: 1 }),
            b("teams", "string[]", "Only issues of these teams link; empty for all"),
            b("onOpen", "string", "What an opened pull request does to its issues", {
                enum: ["started", "none"],
            }),
            b("onMerge", "string", "What a merged pull request does to its issues", {
                enum: ["done", "none"],
            }),
        ],
        "RepoResult",
    ),
    op(
        "unlinkRepo",
        "DELETE",
        `${W}/github/repos/{repo}`,
        "Unlink a GitHub repository",
        "admin",
        [WS, p("repo", "integer", "Linked repository ID", { min: 1 })],
        "Removed",
    ),
];

export type OpName = (typeof OPERATIONS)[number]["name"];

export const BY_NAME = new Map<string, Operation>(OPERATIONS.map((o) => [o.name, o]));

/** Operations that change something run as dry runs on request (`dryRun`). */
export const isChange = (o: Operation) => o.method !== "GET";
