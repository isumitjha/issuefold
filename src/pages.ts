import { Html, html } from "./html.ts";
import { renderMarkdown } from "./markdown.ts";
import { PRIORITIES, PROJECT_STATUSES, RELATION_TYPES, SCOPES, STATE_TYPES } from "./operations.ts";
import { escapeHtml } from "./text.ts";

// Server-rendered pages. Each one is drawn from the answers of JSON API calls; nothing here
// reads the database. Every value goes through the escaping `html` tag, and Markdown through
// the safe renderer. /static/app.js adds the keyboard, the command palette and drag and drop;
// without it every page still works through plain forms.

export interface ViewerJson {
    handle: string;
    name: string;
    kind: string;
    role: string;
    email: string | null;
    scopes: string[];
}

export interface TeamRef {
    key: string;
    name: string;
    private: boolean;
}

/** What every page of a workspace needs: who is looking, and the form token for this browser. */
export interface Chrome {
    workspace: { slug: string; name: string } | null;
    viewer: ViewerJson | null;
    teams: TeamRef[];
    csrf: string;
    path: string;
}

export interface IssueJson {
    key: string;
    team: string;
    number: number;
    title: string;
    description: string;
    state: { name: string; type: string };
    priority: string;
    estimate: number | null;
    assignee: string | null;
    creator: string | null;
    labels: string[];
    dueDate: string | null;
    parent: string | null;
    project: { id: number; name: string | null } | null;
    milestone: string | null;
    cycle: number | null;
    agentReady: boolean;
    acceptance: string;
    claimedBy: string | null;
    claimedAt: string | null;
    claimExpiresAt: string | null;
    staleClaim: string | null;
    branch: string | null;
    prUrl: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface IssueList {
    issues: IssueJson[];
    hasMore: boolean;
}

export interface IssueDetail {
    issue: IssueJson;
    subIssues: IssueJson[];
    relations: {
        id: number;
        type: string;
        issue: { key: string; title: string; state: { name: string; type: string } };
    }[];
    comments: { id: number; author: string; agent: boolean; body: string; createdAt: string }[];
    history: { actor: string; kind: string; detail: Record<string, unknown>; at: string }[];
    links: {
        kind: string;
        repo: string;
        ref: string;
        title: string;
        url: string;
        state: string;
        author: string | null;
    }[];
}

export interface TeamJson {
    key: string;
    name: string;
    private: boolean;
    members: string[];
    states: { name: string; type: string; position: number; issues: number }[];
    cycles: { weeks: number; start: string | null } | null;
    claimHours: number;
}

export interface CycleJson {
    number: number;
    startsOn: string;
    endsOn: string;
    status: string;
    issues: number;
    done: number;
    points: number;
    donePoints: number;
}

export interface AgentWork {
    agents: {
        handle: string;
        name: string;
        issues: {
            key: string;
            title: string;
            state: { name: string; type: string };
            claimedAt: string | null;
            claimExpiresAt: string | null;
            lastUpdate: string | null;
            branch: string | null;
            pr: { url: string; state: string } | null;
        }[];
    }[];
}

interface Progress {
    issues: number;
    started: number;
    done: number;
    canceled: number;
}

export interface ProjectJson {
    id: number;
    name: string;
    description: string;
    status: string;
    lead: string | null;
    targetDate: string | null;
    progress: Progress;
    milestones: { name: string; targetDate: string | null; progress: Progress }[];
}

export interface SearchHit {
    issue: IssueJson;
    snippet: string;
}

export interface ViewJson {
    id: number;
    name: string;
    filters: string;
    shared: boolean;
    owner: string;
    mine: boolean;
}

export interface MemberJson {
    handle: string;
    name: string;
    kind: string;
    role: string;
    email: string | null;
    disabled: boolean;
    hasPassword: boolean;
}

export interface TokenJson {
    id: number;
    label: string;
    user: string;
    scopes: string[];
    teams: string[] | null;
    createdAt: string;
    expiresAt: string | null;
    lastUsedAt: string | null;
}

export interface TemplateJson {
    name: string;
    description: string;
    acceptance: string;
    priority: string;
    labels: string[];
    agentReady: boolean;
}

export interface LabelJson {
    name: string;
    color: string;
    issues: number;
}

export interface RepoJson {
    id: number;
    fullName: string;
    teams: string[] | null;
    onOpen: string;
    onMerge: string;
    webhookUrl: string;
    lastDeliveryAt: string | null;
}

export interface AuditJson {
    id: number;
    actor: string;
    action: string;
    target: string;
    detail: unknown;
    ip: string | null;
    at: string;
}

/** Choices the forms offer: teams, members and labels the viewer can see. */
export interface Options {
    teams: TeamJson[];
    members: MemberJson[];
    labels: LabelJson[];
}

const raw = (s: string) => new Html(s);
const md = (text: string) => raw(renderMarkdown(text));
const base = (c: Chrome) => `/${c.workspace?.slug ?? ""}`;
const on = (cond: boolean, attribute: string) => (cond ? raw(` ${attribute}`) : "");
const when = (iso: string | null) =>
    iso
        ? html`<time datetime="${iso}" data-ago>${iso.slice(0, 16).replace("T", " ")} UTC</time>`
        : "";
const canWrite = (c: Chrome) => c.viewer?.scopes.includes("write") ?? false;
const isAdmin = (c: Chrome) => c.viewer?.role === "admin";

export const PRIORITY_LABELS: Record<string, string> = {
    none: "No priority",
    urgent: "Urgent",
    high: "High",
    medium: "Medium",
    low: "Low",
};
const STATE_TYPE_LABELS: Record<string, string> = {
    backlog: "Backlog",
    unstarted: "Not started",
    started: "In progress",
    done: "Done",
    canceled: "Canceled",
};

function layout(
    title: string,
    c: Chrome,
    body: Html,
    opts: { section?: string; team?: string } = {},
): string {
    const ws = c.workspace;
    const link = (href: string, label: string, section: string) =>
        html`<a href="${href}"${on(opts.section === section, 'aria-current="page"')}>${label}</a>`;
    const nav =
        ws && c.viewer
            ? html`<nav aria-label="Main">
                  ${link(`/${ws.slug}`, "My issues", "home")}
                  ${c.teams.map((t) => link(`/${ws.slug}/team/${t.key}`, t.name, `team:${t.key}`))}
                  ${link(`/${ws.slug}/projects`, "Projects", "projects")}
                  ${link(`/${ws.slug}/views`, "Views", "views")}
                  ${link(`/${ws.slug}/agents`, "Agents", "agents")}
                  ${isAdmin(c) ? link(`/${ws.slug}/settings`, "Settings", "settings") : ""}
              </nav>
              <form class="search" role="search" method="get" action="/${ws.slug}/search">
                  <input type="search" name="q" placeholder="Search issues" aria-label="Search issues" data-search>
              </form>
              <button type="button" class="ghost kbd" data-palette title="Command palette">⌘K</button>
              <span class="who">
                  <a href="/${ws.slug}/me">${c.viewer.name}</a>
                  <form class="inline" method="post" action="/${ws.slug}/logout">
                      <input type="hidden" name="_csrf" value="${c.csrf}">
                      <button class="ghost" type="submit">Sign out</button>
                  </form>
              </span>`
            : "";
    return `<!doctype html>
${html`<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="csrf-token" content="${c.csrf}">
<title>${title}${ws ? ` · ${ws.name}` : " · issuefold"}</title>
<link rel="stylesheet" href="/static/style.css">
<script src="/static/app.js" defer></script>
</head>
<body data-ws="${ws?.slug ?? ""}" data-team="${opts.team ?? ""}" data-admin="${isAdmin(c) ? "1" : ""}">
<a class="skip" href="#main">Skip to content</a>
<header class="top"><div class="bar">
  <a class="brand" href="/${ws?.slug ?? ""}">${ws?.name ?? "issuefold"}</a>
  ${nav}
</div></header>
<main id="main">${body}</main>
<footer>issuefold, self-hosted. Press <kbd>?</kbd> for keyboard shortcuts.</footer>
</body>
</html>`}`;
}

/** A form that runs one API operation, with this browser's CSRF token. */
function opForm(
    c: Chrome,
    op: string,
    fields: Html | (Html | string)[] | string,
    button: string,
    opts: { back?: string; cls?: string; danger?: boolean; auto?: boolean; label?: string } = {},
): Html {
    return html`<form method="post" action="${base(c)}/do" class="${opts.cls ?? ""}"${on(opts.auto === true, "data-autosubmit")}${opts.label ? raw(` aria-label="${escapeHtml(opts.label)}"`) : ""}>
        <input type="hidden" name="_op" value="${op}">
        <input type="hidden" name="_csrf" value="${c.csrf}">
        <input type="hidden" name="_back" value="${opts.back ?? c.path}">
        ${fields}
        <button type="submit" class="${opts.danger ? "danger" : ""}">${button}</button>
    </form>`;
}

const hidden = (name: string, value: string | number) =>
    html`<input type="hidden" name="${name}" value="${String(value)}">`;

function select(
    name: string,
    options: [string, string][],
    current: string | null,
    label: string,
    extra = "",
): Html {
    return html`<label>${label}
        <select name="${name}"${extra ? raw(` ${extra}`) : ""}>
            ${options.map(([value, text]) => html`<option value="${value}"${on(value === (current ?? ""), "selected")}>${text}</option>`)}
        </select></label>`;
}

function statePill(state: { name: string; type: string }): Html {
    return html`<span class="state st-${state.type}">${state.name}</span>`;
}

function priorityPill(priority: string): Html {
    return html`<span class="prio p-${priority}" title="${PRIORITY_LABELS[priority] ?? priority}">${priority === "none" ? "—" : (PRIORITY_LABELS[priority] ?? priority)}</span>`;
}

/** A label with its colour as an SVG dot: inline styles are not allowed by the page's CSP. */
function labelPill(name: string, labels: LabelJson[]): Html {
    const color =
        labels.find((l) => l.name.toLowerCase() === name.toLowerCase())?.color ?? "#888888";
    return html`<span class="label"><svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true"><circle cx="4" cy="4" r="4" fill="${/^#[0-9a-f]{6}$/i.test(color) ? color : "#888888"}"/></svg>${name}</span>`;
}

function agentBadges(issue: IssueJson): Html {
    return html`${issue.agentReady && !issue.claimedBy ? html`<span class="badge ready" title="An agent may claim this">agent-ready</span>` : ""}${issue.claimedBy ? html`<span class="badge claimed" title="Claimed">claimed by @${issue.claimedBy}</span>` : ""}${issue.staleClaim && !issue.claimedBy ? html`<span class="badge stale" title="Its agent stopped updating it, so the claim was released">stale claim by @${issue.staleClaim}</span>` : ""}`;
}

function issueRow(c: Chrome, issue: IssueJson, labels: LabelJson[]): Html {
    const href = `${base(c)}/issue/${issue.key}`;
    return html`<li class="row" data-nav data-href="${href}" data-key="${issue.key}">
        ${priorityPill(issue.priority)}
        <a class="key" href="${href}">${issue.key}</a>
        <a class="title" href="${href}">${issue.title}</a>
        <span class="tags">${issue.labels.map((l) => labelPill(l, labels))}${agentBadges(issue)}</span>
        ${issue.dueDate ? html`<span class="due" title="Due">${issue.dueDate}</span>` : ""}
        ${statePill(issue.state)}
        <span class="assignee">${issue.assignee ? `@${issue.assignee}` : ""}</span>
    </li>`;
}

function issueList(c: Chrome, issues: IssueJson[], labels: LabelJson[], empty: string): Html {
    if (issues.length === 0) return html`<p class="empty">${empty}</p>`;
    return html`<ul class="rows" data-list>${issues.map((i) => issueRow(c, i, labels))}</ul>`;
}

/** Issues grouped by state, in the team's workflow order (or by state type without a team). */
function groupedList(
    c: Chrome,
    issues: IssueJson[],
    team: TeamJson | null,
    labels: LabelJson[],
): Html {
    const groups: [string, IssueJson[]][] = team
        ? team.states.map((s) => [s.name, issues.filter((i) => i.state.name === s.name)])
        : STATE_TYPES.map((t) => [
              STATE_TYPE_LABELS[t] as string,
              issues.filter((i) => i.state.type === t),
          ]);
    const shown = groups.filter(([, list]) => list.length > 0);
    if (shown.length === 0) return html`<p class="empty">No issues match.</p>`;
    return html`<ul class="rows" data-list>${shown.map(
        ([name, list]) =>
            html`<li class="group"><h2>${name} <span class="muted">${list.length}</span></h2></li>${list.map((i) => issueRow(c, i, labels))}`,
    )}</ul>`;
}

function teamTabs(c: Chrome, team: TeamJson, current: string): Html {
    const t = `${base(c)}/team/${team.key}`;
    const tab = (href: string, label: string, id: string) =>
        html`<a href="${href}"${on(current === id, 'aria-current="page"')}>${label}</a>`;
    return html`<div class="tabs">
        ${tab(t, "List", "list")}
        ${tab(`${t}/board`, "Board", "board")}
        ${team.cycles ? tab(`${t}/cycles`, "Cycles", "cycles") : ""}
        ${canWrite(c) ? html`<a class="button" href="${base(c)}/new?team=${team.key}">New issue <kbd>c</kbd></a>` : ""}
    </div>`;
}

// --- pages ------------------------------------------------------------------------------------

export function messagePage(c: Chrome, title: string, message: string, back?: string): string {
    return layout(
        title,
        c,
        html`<div class="card narrow"><h1>${title}</h1><p>${message}</p>${back ? html`<p><a href="${back}">Go back</a></p>` : ""}</div>`,
    );
}

export function rootPage(c: Chrome, empty: boolean): string {
    return layout(
        "issuefold",
        c,
        html`<div class="card narrow"><h1>issuefold</h1><p>${
            empty
                ? html`No workspace yet. On the server, run <code>issuefold create-workspace --slug acme --name "Acme" --admin-email you@example.com --yes</code> and open the setup link it prints.`
                : "Open your workspace's address to sign in."
        }</p></div>`,
    );
}

export function loginPage(c: Chrome, next: string, error: string | null): string {
    return layout(
        "Sign in",
        c,
        html`<div class="card narrow">
            <h1>Sign in to ${c.workspace?.name ?? ""}</h1>
            ${error ? html`<p class="error" role="alert">${error}</p>` : ""}
            <form method="post" action="${base(c)}/login" class="stack">
                <input type="hidden" name="_csrf" value="${c.csrf}">
                <input type="hidden" name="next" value="${next}">
                <label>Email <input type="email" name="email" autocomplete="username" required autofocus></label>
                <label>Password <input type="password" name="password" autocomplete="current-password" required></label>
                <button type="submit">Sign in</button>
            </form>
            <p class="muted small">No password yet? Ask an admin for a sign-in link.</p>
        </div>`,
    );
}

export function invitePage(
    c: Chrome,
    token: string,
    email: string | null,
    error: string | null,
): string {
    if (token === "")
        return messagePage(
            c,
            "Link no longer works",
            "This link was used already or has expired. Ask an admin for a new one.",
            `${base(c)}/login`,
        );
    return layout(
        "Set your password",
        c,
        html`<div class="card narrow">
            <h1>Set your password</h1>
            ${email ? html`<p>You sign in as <strong>${email}</strong>.</p>` : ""}
            ${error ? html`<p class="error" role="alert">${error}</p>` : ""}
            <form method="post" action="${base(c)}/invite" class="stack">
                <input type="hidden" name="_csrf" value="${c.csrf}">
                <input type="hidden" name="token" value="${token}">
                <label>New password (at least 10 characters)
                    <input type="password" name="password" autocomplete="new-password" minlength="10" required autofocus></label>
                <button type="submit">Save and sign in</button>
            </form>
        </div>`,
    );
}

export function secretPage(
    c: Chrome,
    title: string,
    note: string,
    secret: string,
    back: string,
): string {
    return layout(
        title,
        c,
        html`<div class="card narrow"><h1>${title}</h1><p>${note}</p>
            <p><input class="mono" type="text" readonly value="${secret}" aria-label="${title}" data-select></p>
            <p><a href="${back}">Done</a></p></div>`,
    );
}

export function homePage(c: Chrome, mine: IssueJson[], agents: AgentWork["agents"]): string {
    const working = agents.filter((a) => a.issues.length > 0);
    return layout(
        "My issues",
        c,
        html`<h1>My issues</h1>
        ${issueList(c, mine, [], "Nothing is assigned to you. Pick something from a team, or press c to create an issue.")}
        <h2>Agents at work</h2>
        ${working.length === 0 ? html`<p class="empty">No agent is working on anything right now.</p>` : agentLane(c, working)}`,
        { section: "home" },
    );
}

function filterBar(
    c: Chrome,
    team: TeamJson | null,
    filters: Record<string, string>,
    o: Options,
): Html {
    const action = team ? `${base(c)}/team/${team.key}` : `${base(c)}/issues`;
    return html`<form class="filters" method="get" action="${action}" data-autosubmit>
        ${team ? "" : select("team", [["", "Any team"], ...o.teams.map((t): [string, string] => [t.key, t.name])], filters.team ?? "", "Team")}
        ${select(
            "open",
            [
                ["true", "Open"],
                ["false", "Closed"],
                ["", "All"],
            ],
            filters.open ?? "",
            "Status",
        )}
        ${select("assignee", [["", "Anyone"], ["me", "Me"], ["none", "Nobody"], ...o.members.map((m): [string, string] => [m.handle, `@${m.handle}`])], filters.assignee ?? "", "Assignee")}
        ${select("label", [["", "Any label"], ...o.labels.map((l): [string, string] => [l.name, l.name])], filters.label ?? "", "Label")}
        ${select("priority", [["", "Any priority"], ...PRIORITIES.map((p): [string, string] => [p, PRIORITY_LABELS[p] as string])], filters.priority ?? "", "Priority")}
        ${select(
            "agentReady",
            [
                ["", "All issues"],
                ["true", "Agent-ready"],
                ["false", "Not agent-ready"],
            ],
            filters.agentReady ?? "",
            "Agents",
        )}
        ${select(
            "sort",
            [
                ["priority", "Priority"],
                ["updated", "Last updated"],
                ["created", "Newest"],
                ["due", "Due date"],
            ],
            filters.sort ?? "priority",
            "Sort",
        )}
        ${filters.q ? hidden("q", filters.q) : ""}
        <noscript><button type="submit">Filter</button></noscript>
    </form>`;
}

export function listPage(
    c: Chrome,
    team: TeamJson | null,
    filters: Record<string, string>,
    list: IssueList,
    o: Options,
): string {
    const query = new URLSearchParams(
        Object.entries(filters).filter(([, v]) => v !== ""),
    ).toString();
    return layout(
        team ? team.name : "Issues",
        c,
        html`<div class="head"><h1>${team ? team.name : "Issues"} ${team?.private ? html`<span class="badge">private</span>` : ""}</h1>${team ? teamTabs(c, team, "list") : ""}</div>
        ${filterBar(c, team, filters, o)}
        ${groupedList(c, list.issues, team, o.labels)}
        ${list.hasMore ? html`<p class="muted">Showing the first ${list.issues.length}. Narrow the filters to see the rest.</p>` : ""}
        <details class="save-view"><summary>Save these filters as a view</summary>
            ${opForm(c, "createView", [hidden("filters", query), html`<label>Name <input name="name" required maxlength="80"></label>`, canWrite(c) ? html`<label class="check">${hidden("shared", "false")}<input type="checkbox" name="shared" value="true"> Share with everyone</label>` : ""], "Save view")}
        </details>`,
        { section: team ? `team:${team.key}` : "", ...(team ? { team: team.key } : {}) },
    );
}

function agentLane(c: Chrome, agents: AgentWork["agents"]): Html {
    return html`<ul class="lane">${agents.map(
        (a) => html`<li class="agent">
            <div class="who-agent"><span class="avatar" aria-hidden="true">🤖</span> <strong>@${a.handle}</strong> <span class="muted">${a.name}</span></div>
            ${
                a.issues.length === 0
                    ? html`<p class="muted small">Idle</p>`
                    : html`<ul>${a.issues.map(
                          (i) => html`<li>
                          <a class="key" href="${base(c)}/issue/${i.key}">${i.key}</a> <span class="title">${i.title}</span>
                          ${statePill(i.state)}
                          <span class="small muted">updated ${when(i.lastUpdate)}${i.claimExpiresAt ? html`, claim lasts until ${when(i.claimExpiresAt)}` : ""}</span>
                          ${i.branch ? html`<code class="small">${i.branch}</code>` : ""}
                          ${i.pr ? html`<a class="small" href="${i.pr.url}" rel="noopener noreferrer">PR (${i.pr.state})</a>` : ""}
                      </li>`,
                      )}</ul>`
            }
        </li>`,
    )}</ul>`;
}

export function boardPage(
    c: Chrome,
    team: TeamJson,
    issues: IssueJson[],
    agents: AgentWork["agents"],
): string {
    const working = agents.filter((a) => a.issues.length > 0);
    const columns = team.states.filter((s) => s.type !== "canceled");
    return layout(
        `${team.name} board`,
        c,
        html`<div class="head"><h1>${team.name}</h1>${teamTabs(c, team, "board")}</div>
        <section aria-label="Agent lane" class="lane-wrap"><h2>Agent lane</h2>
            ${working.length === 0 ? html`<p class="empty">No agent is working on ${team.key} issues. Mark issues agent-ready, with acceptance criteria, for agents to claim.</p>` : agentLane(c, working)}
        </section>
        <p class="muted small hint">Drag cards between columns, or select one with <kbd>j</kbd>/<kbd>k</kbd> and move it with <kbd>[</kbd> and <kbd>]</kbd>.</p>
        <div class="board" data-board data-team="${team.key}">${columns.map((s) => {
            const cards = issues.filter((i) => i.state.name === s.name);
            return html`<section class="col" data-state="${s.name}" aria-label="${s.name}">
                <h2>${statePill({ name: s.name, type: s.type })} <span class="muted">${cards.length}</span></h2>
                <ol>${cards.map(
                    (
                        i,
                    ) => html`<li class="card" draggable="${canWrite(c) ? "true" : "false"}" data-nav data-key="${i.key}" data-href="${base(c)}/issue/${i.key}" tabindex="-1">
                        <div class="card-top"><a class="key" href="${base(c)}/issue/${i.key}">${i.key}</a>${priorityPill(i.priority)}</div>
                        <a class="title" href="${base(c)}/issue/${i.key}">${i.title}</a>
                        <div class="tags">${i.labels.map((l) => html`<span class="label">${l}</span>`)}${agentBadges(i)}${i.assignee ? html`<span class="assignee">@${i.assignee}</span>` : ""}</div>
                    </li>`,
                )}</ol>
            </section>`;
        })}</div>`,
        { section: `team:${team.key}`, team: team.key },
    );
}

export function cyclesPage(
    c: Chrome,
    team: TeamJson,
    cycles: CycleJson[],
    current: IssueJson[],
): string {
    return layout(
        `${team.name} cycles`,
        c,
        html`<div class="head"><h1>${team.name}</h1>${teamTabs(c, team, "cycles")}</div>
        <p class="muted">Cycles of ${team.cycles?.weeks ?? 0} ${team.cycles?.weeks === 1 ? "week" : "weeks"}. When a cycle ends, its unfinished issues move to the next one.</p>
        <ul class="cycles">${cycles.map(
            (cy) => html`<li class="card">
                <strong>Cycle ${cy.number}</strong> <span class="badge">${cy.status}</span>
                <span class="muted small">${cy.startsOn} to ${cy.endsOn}</span>
                <progress max="${Math.max(cy.issues, 1)}" value="${cy.done}" aria-label="Cycle ${cy.number} progress"></progress>
                <span class="small">${cy.done} of ${cy.issues} done${cy.points ? `, ${cy.donePoints} of ${cy.points} points` : ""}</span>
            </li>`,
        )}</ul>
        <h2>In the current cycle</h2>
        ${issueList(c, current, [], "Nothing is planned into the current cycle.")}`,
        { section: `team:${team.key}`, team: team.key },
    );
}

const HISTORY: Record<string, (d: Record<string, unknown>) => string> = {
    created: (d) =>
        d.template ? `created the issue from the template ${d.template}` : "created the issue",
    moved: (d) => `moved it from ${d.from} to ${d.to}`,
    state: (d) => `moved it from ${d.from} to ${d.to}`,
    title: () => "renamed it",
    description: () => "edited the description",
    acceptance: () => "edited the acceptance criteria",
    priority: (d) => `set the priority to ${PRIORITY_LABELS[String(d.to)] ?? d.to}`,
    estimate: (d) => `set the estimate to ${d.to ?? "none"}`,
    assignee: (d) => (d.to ? `assigned it to @${d.to}` : "unassigned it"),
    labels: (d) => `set the labels to ${(d.to as string[]).join(", ") || "none"}`,
    dueDate: (d) => (d.to ? `set the due date to ${d.to}` : "removed the due date"),
    parent: (d) => (d.to ? `made it a sub-issue of ${d.to}` : "removed its parent"),
    project: (d) => (d.to ? `moved it to the project ${d.to}` : "removed it from its project"),
    milestone: (d) => (d.to ? `set the milestone to ${d.to}` : "removed the milestone"),
    cycle: (d) =>
        d.rolledOver
            ? `rolled it over from cycle ${d.from} to cycle ${d.to}`
            : d.to
              ? `planned it for cycle ${d.to}`
              : "took it out of its cycle",
    agentReady: (d) => (d.to ? "marked it agent-ready" : "marked it not agent-ready"),
    claimed: () => "claimed it",
    released: (d) =>
        d.stale ? `released the claim of @${d.from}: no update for too long` : "released it",
    branch: (d) => (d.to ? `set the branch to ${d.to}` : "cleared the branch"),
    prUrl: (d) => (d.to ? "linked a pull request" : "cleared the pull request"),
    relation: (d) =>
        d.added
            ? `added a relation: ${String(d.added).replace("_", " ")} ${d.issue}`
            : "removed a relation",
    github: (d) =>
        `linked ${d.linked === "pr" ? `pull request #${d.ref}` : `branch ${d.ref}`} in ${d.repo}`,
};

export function issuePage(
    c: Chrome,
    d: IssueDetail,
    o: Options & { team: TeamJson | null; projects: ProjectJson[]; cycles: CycleJson[] },
): string {
    const i = d.issue;
    const write = canWrite(c);
    const mine = i.claimedBy !== null && i.claimedBy === c.viewer?.handle;
    const closed = i.state.type === "done" || i.state.type === "canceled";
    const project = o.projects.find((p) => p.id === i.project?.id) ?? null;
    const states = o.team?.states ?? [];
    const props = html`
        ${select(
            "state",
            states.map((s): [string, string] => [s.name, s.name]),
            i.state.name,
            "Status",
            'data-key="s"',
        )}
        ${select(
            "priority",
            PRIORITIES.map((p): [string, string] => [p, PRIORITY_LABELS[p] as string]),
            i.priority,
            "Priority",
        )}
        ${select("assignee", [["", "Nobody"], ...o.members.filter((m) => !m.disabled).map((m): [string, string] => [m.handle, `@${m.handle}${m.kind === "agent" ? " (agent)" : ""}`])], i.assignee ?? "", "Assignee")}
        <label>Labels ${hidden("labels", "")}
            <select name="labels" multiple size="${Math.min(Math.max(o.labels.length, 2), 6)}">
                ${o.labels.map((l) => html`<option value="${l.name}"${on(i.labels.includes(l.name), "selected")}>${l.name}</option>`)}
            </select></label>
        <label>Estimate <input type="number" name="estimate" min="0" max="100" value="${i.estimate ?? ""}"></label>
        <label>Due <input type="date" name="dueDate" value="${i.dueDate ?? ""}"></label>
        ${select("project", [["0", "No project"], ...o.projects.map((p): [string, string] => [String(p.id), p.name])], String(i.project?.id ?? 0), "Project")}
        ${project && project.milestones.length > 0 ? select("milestone", [["", "No milestone"], ...project.milestones.map((m): [string, string] => [m.name, m.name])], i.milestone ?? "", "Milestone") : ""}
        ${o.team?.cycles ? select("cycle", [["", "No cycle"], ...o.cycles.filter((cy) => cy.status !== "completed").map((cy): [string, string] => [String(cy.number), `Cycle ${cy.number} (${cy.status})`])], i.cycle === null ? "" : String(i.cycle), "Cycle") : ""}
        <label class="check">${hidden("agentReady", "false")}<input type="checkbox" name="agentReady" value="true"${on(i.agentReady, "checked")}> Agent-ready</label>`;
    const sidebar = html`<aside class="props card">
        ${
            write
                ? opForm(c, "updateIssue", [hidden("issue", i.key), props], "Save", {
                      cls: "stack",
                      auto: true,
                      label: "Properties",
                  })
                : mine
                  ? opForm(
                        c,
                        "updateIssue",
                        [
                            hidden("issue", i.key),
                            select(
                                "state",
                                states.map((s): [string, string] => [s.name, s.name]),
                                i.state.name,
                                "Status",
                            ),
                        ],
                        "Save",
                        { cls: "stack", auto: true },
                    )
                  : html`<dl class="facts"><dt>Status</dt><dd>${statePill(i.state)}</dd><dt>Priority</dt><dd>${priorityPill(i.priority)}</dd><dt>Assignee</dt><dd>${i.assignee ? `@${i.assignee}` : "Nobody"}</dd></dl>`
        }
        <div class="actions">
            ${i.agentReady && !i.claimedBy && !closed && c.viewer?.scopes.includes("claim") ? opForm(c, "claimIssue", hidden("issue", i.key), "Claim") : ""}
            ${i.claimedBy && (mine || isAdmin(c)) ? opForm(c, "releaseIssue", hidden("issue", i.key), "Release claim") : ""}
            ${!closed && (write || mine) ? opForm(c, "closeIssue", [hidden("issue", i.key), hidden("reason", "done")], "Close as done") : ""}
            ${!closed && (write || mine) ? opForm(c, "closeIssue", [hidden("issue", i.key), hidden("reason", "canceled")], "Cancel issue", { cls: "quiet" }) : ""}
            ${isAdmin(c) ? opForm(c, "deleteIssue", hidden("issue", i.key), "Delete", { danger: true, cls: "confirm" }) : ""}
        </div>
        ${
            write && !i.claimedBy && o.teams.some((t) => t.key !== i.team)
                ? opForm(
                      c,
                      "moveIssue",
                      [
                          hidden("issue", i.key),
                          select(
                              "team",
                              o.teams
                                  .filter((t) => t.key !== i.team)
                                  .map((t): [string, string] => [t.key, `${t.name} (${t.key})`]),
                              null,
                              "Move to team",
                          ),
                      ],
                      "Move",
                      { cls: "row-form" },
                  )
                : ""
        }
        <dl class="facts small">
            <dt>Created</dt><dd>${when(i.createdAt)}${i.creator ? ` by @${i.creator}` : ""}</dd>
            <dt>Updated</dt><dd>${when(i.updatedAt)}</dd>
            ${i.claimedBy ? html`<dt>Claimed</dt><dd>@${i.claimedBy}, ${when(i.claimedAt)}</dd>` : ""}
            ${i.claimExpiresAt ? html`<dt>Claim lasts until</dt><dd>${when(i.claimExpiresAt)}</dd>` : ""}
            ${i.branch ? html`<dt>Branch</dt><dd><code>${i.branch}</code></dd>` : ""}
            ${i.prUrl ? html`<dt>Pull request</dt><dd><a href="${i.prUrl}" rel="noopener noreferrer">${i.prUrl}</a></dd>` : ""}
        </dl>
    </aside>`;
    const body = html`
        <p class="crumbs"><a href="${base(c)}/team/${i.team}">${o.team?.name ?? i.team}</a> › ${i.key}${i.parent ? html` · sub-issue of <a href="${base(c)}/issue/${i.parent}">${i.parent}</a>` : ""}</p>
        <div class="issue">
          <article class="main">
            <h1>${i.title}</h1>
            <div class="tags">${statePill(i.state)} ${priorityPill(i.priority)} ${i.labels.map((l) => labelPill(l, o.labels))} ${agentBadges(i)}</div>
            <div class="prose">${i.description ? md(i.description) : html`<p class="muted">No description.</p>`}</div>
            ${i.acceptance ? html`<section class="acceptance"><h2>Acceptance criteria</h2><div class="prose">${md(i.acceptance)}</div></section>` : ""}
            ${
                write
                    ? html`<details class="edit" data-edit><summary>Edit <kbd>e</kbd></summary>
                ${opForm(
                    c,
                    "updateIssue",
                    [
                        hidden("issue", i.key),
                        html`<label>Title <input name="title" value="${i.title}" required maxlength="300"></label>`,
                        html`<label>Description (Markdown) <textarea name="description" rows="8">${i.description}</textarea></label>`,
                        html`<label>Acceptance criteria (Markdown; needed for agent-ready) <textarea name="acceptance" rows="5">${i.acceptance}</textarea></label>`,
                    ],
                    "Save",
                    { cls: "stack" },
                )}
            </details>`
                    : ""
            }

            <section><h2>Sub-issues</h2>
                ${issueList(c, d.subIssues, o.labels, "No sub-issues.")}
                ${write ? html`<p><a href="${base(c)}/new?team=${i.team}&amp;parent=${i.key}">Add a sub-issue</a></p>` : ""}
            </section>

            <section><h2>Relations</h2>
                ${
                    d.relations.length === 0
                        ? html`<p class="empty">None.</p>`
                        : html`<ul class="plain">${d.relations.map(
                              (
                                  r,
                              ) => html`<li>${r.type.replace("_", " ")} <a class="key" href="${base(c)}/issue/${r.issue.key}">${r.issue.key}</a> ${r.issue.title} ${statePill(r.issue.state)}
                        ${write ? opForm(c, "removeRelation", [hidden("issue", i.key), hidden("relation", r.id)], "Remove", { cls: "inline quiet" }) : ""}</li>`,
                          )}</ul>`
                }
                ${
                    write
                        ? opForm(
                              c,
                              "addRelation",
                              [
                                  hidden("issue", i.key),
                                  select(
                                      "type",
                                      RELATION_TYPES.map((t): [string, string] => [
                                          t,
                                          t.replace("_", " "),
                                      ]),
                                      "related",
                                      "This issue",
                                  ),
                                  html`<label>Other issue <input name="other" placeholder="ENG-12" required maxlength="20"></label>`,
                              ],
                              "Add relation",
                              { cls: "row-form" },
                          )
                        : ""
                }
            </section>

            ${
                d.links.length > 0
                    ? html`<section><h2>GitHub</h2><ul class="plain">${d.links.map(
                          (l) =>
                              html`<li>${l.kind === "pr" ? `PR #${l.ref}` : "Branch"} <a href="${l.url}" rel="noopener noreferrer">${l.title}</a> <span class="badge">${l.state}</span> <span class="muted small">${l.repo}${l.author ? ` · @${l.author}` : ""}</span></li>`,
                      )}</ul></section>`
                    : ""
            }

            <section><h2>Comments</h2>
                ${
                    d.comments.length === 0
                        ? html`<p class="empty">No comments yet.</p>`
                        : html`<ol class="comments">${d.comments.map(
                              (
                                  cm,
                              ) => html`<li class="card"><div class="small muted"><strong>@${cm.author}</strong>${cm.agent ? html` <span class="badge">agent</span>` : ""} · ${when(cm.createdAt)}
                        ${cm.author === c.viewer?.handle || isAdmin(c) ? opForm(c, "deleteComment", [hidden("issue", i.key), hidden("comment", cm.id)], "Delete", { cls: "inline quiet" }) : ""}</div>
                        <div class="prose">${md(cm.body)}</div></li>`,
                          )}</ol>`
                }
                ${c.viewer?.scopes.includes("comment") ? opForm(c, "addComment", [hidden("issue", i.key), html`<label>Comment (Markdown) <textarea name="body" rows="4" required data-comment></textarea></label>`], "Comment", { cls: "stack" }) : ""}
            </section>

            <section><h2>History</h2><ol class="history">${d.history.map(
                (h) =>
                    html`<li><strong>@${h.actor}</strong> ${(HISTORY[h.kind] ?? (() => `changed ${h.kind}`))(h.detail)} <span class="muted small">${when(h.at)}</span></li>`,
            )}</ol></section>
          </article>
          ${sidebar}
        </div>`;
    return layout(`${i.key} ${i.title}`, c, body, { section: `team:${i.team}`, team: i.team });
}

export function newIssuePage(
    c: Chrome,
    team: string | null,
    parent: string | null,
    o: Options,
    t: { templates: Record<string, TemplateJson[]>; chosen: TemplateJson | null },
): string {
    const from = t.chosen;
    const choices = o.teams.filter((x) => (t.templates[x.key] ?? []).length > 0);
    const query = (key: string, name: string) =>
        `?team=${encodeURIComponent(key)}&template=${encodeURIComponent(name)}${parent ? `&parent=${encodeURIComponent(parent)}` : ""}`;
    return layout(
        "New issue",
        c,
        html`<div class="card narrow"><h1>New issue</h1>
        ${
            choices.length > 0
                ? html`<p class="small">Start from a template: ${choices.map(
                      (x) =>
                          html`<span class="muted">${x.key}</span> ${(t.templates[x.key] ?? []).map((tpl) => html`<a href="${base(c)}/new${query(x.key, tpl.name)}"${on(tpl === from, 'aria-current="true"')}>${tpl.name}</a> `)}`,
                  )}</p>`
                : ""
        }
        ${opForm(
            c,
            "createIssue",
            [
                select(
                    "team",
                    o.teams.map((x): [string, string] => [x.key, `${x.name} (${x.key})`]),
                    team?.toUpperCase() ?? o.teams[0]?.key ?? "",
                    "Team",
                ),
                html`<label>Title <input name="title" required maxlength="300" autofocus></label>`,
                html`<label>Description (Markdown) <textarea name="description" rows="6">${from?.description ?? ""}</textarea></label>`,
                select(
                    "priority",
                    PRIORITIES.map((p): [string, string] => [p, PRIORITY_LABELS[p] as string]),
                    from?.priority ?? "none",
                    "Priority",
                ),
                select(
                    "assignee",
                    [
                        ["", "Nobody"],
                        ["me", "Me"],
                        ...o.members
                            .filter((m) => !m.disabled)
                            .map((m): [string, string] => [m.handle, `@${m.handle}`]),
                    ],
                    "",
                    "Assignee",
                ),
                o.labels.length > 0
                    ? html`<label>Labels <select name="labels" multiple size="${Math.min(o.labels.length, 6)}">${o.labels.map((l) => html`<option value="${l.name}"${on(from?.labels.includes(l.name) ?? false, "selected")}>${l.name}</option>`)}</select></label>`
                    : "",
                parent
                    ? html`<label>Parent <input name="parent" value="${parent}" maxlength="20"></label>`
                    : "",
                html`<label>Acceptance criteria (Markdown) <textarea name="acceptance" rows="4" placeholder="- [ ] What must be true when this is done">${from?.acceptance ?? ""}</textarea></label>`,
                html`<label class="check">${hidden("agentReady", "false")}<input type="checkbox" name="agentReady" value="true"${on(from?.agentReady ?? false, "checked")}> Agent-ready: an agent may claim it</label>`,
            ],
            "Create issue",
            { cls: "stack", back: `${base(c)}/new` },
        )}</div>`,
    );
}

function progressBar(p: Progress, label: string): Html {
    const total = Math.max(p.issues - p.canceled, 0);
    return html`<progress max="${Math.max(total, 1)}" value="${p.done}" aria-label="${label}"></progress> <span class="small muted">${p.done} of ${total} done</span>`;
}

export function projectsPage(c: Chrome, projects: ProjectJson[]): string {
    return layout(
        "Projects",
        c,
        html`<h1>Projects</h1>
        ${
            projects.length === 0
                ? html`<p class="empty">No projects yet.</p>`
                : html`<ul class="rows" data-list>${projects.map(
                      (
                          p,
                      ) => html`<li class="row" data-nav data-href="${base(c)}/project/${p.id}"><a class="title" href="${base(c)}/project/${p.id}">${p.name}</a>
                <span class="badge">${p.status}</span> ${p.targetDate ? html`<span class="due">${p.targetDate}</span>` : ""} ${progressBar(p.progress, `${p.name} progress`)}</li>`,
                  )}</ul>`
        }
        ${
            canWrite(c)
                ? html`<details><summary>New project</summary>${opForm(
                      c,
                      "createProject",
                      [
                          html`<label>Name <input name="name" required maxlength="80"></label>`,
                          html`<label>Description (Markdown) <textarea name="description" rows="3"></textarea></label>`,
                          html`<label>Target date <input type="date" name="targetDate"></label>`,
                      ],
                      "Create project",
                      { cls: "stack" },
                  )}</details>`
                : ""
        }`,
        { section: "projects" },
    );
}

export function projectPage(c: Chrome, p: ProjectJson, issues: IssueJson[]): string {
    const write = canWrite(c);
    return layout(
        p.name,
        c,
        html`<p class="crumbs"><a href="${base(c)}/projects">Projects</a> › ${p.name}</p>
        <h1>${p.name} <span class="badge">${p.status}</span></h1>
        <p>${progressBar(p.progress, "Project progress")} ${p.lead ? html`· led by @${p.lead}` : ""} ${p.targetDate ? html`· target ${p.targetDate}` : ""}</p>
        ${p.description ? html`<div class="prose">${md(p.description)}</div>` : ""}
        ${
            write
                ? opForm(
                      c,
                      "updateProject",
                      [
                          hidden("project", p.id),
                          select(
                              "status",
                              PROJECT_STATUSES.map((s): [string, string] => [s, s]),
                              p.status,
                              "Status",
                          ),
                      ],
                      "Save",
                      { cls: "row-form", auto: true },
                  )
                : ""
        }
        <h2>Milestones</h2>
        ${
            p.milestones.length === 0
                ? html`<p class="empty">No milestones.</p>`
                : html`<ul class="plain">${p.milestones.map(
                      (m) =>
                          html`<li><strong>${m.name}</strong> ${m.targetDate ? html`<span class="due">${m.targetDate}</span>` : ""} ${progressBar(m.progress, `${m.name} progress`)}</li>`,
                  )}</ul>`
        }
        ${write ? opForm(c, "createMilestone", [hidden("project", p.id), html`<label>Name <input name="name" required maxlength="80"></label>`, html`<label>Target <input type="date" name="targetDate"></label>`], "Add milestone", { cls: "row-form" }) : ""}
        <h2>Issues</h2>
        ${issueList(c, issues, [], "No issues in this project. Set an issue's project to add it.")}`,
        { section: "projects" },
    );
}

/** A search snippet: escaped text, with the matched words (between ** marks) highlighted. */
function snippet(s: string): Html {
    return raw(escapeHtml(s).replace(/\*\*(.+?)\*\*/g, "<mark>$1</mark>"));
}

export function searchPage(c: Chrome, q: string, hits: SearchHit[]): string {
    return layout(
        q ? `Search: ${q}` : "Search",
        c,
        html`<h1>Search</h1>
        <form method="get" action="${base(c)}/search" class="row-form"><label>Find <input type="search" name="q" value="${q}" autofocus></label><button type="submit">Search</button></form>
        ${
            q === ""
                ? ""
                : hits.length === 0
                  ? html`<p class="empty">Nothing matches “${q}”.</p>`
                  : html`<ul class="rows" data-list>${hits.map(
                        (
                            h,
                        ) => html`<li class="row" data-nav data-href="${base(c)}/issue/${h.issue.key}">
                <a class="key" href="${base(c)}/issue/${h.issue.key}">${h.issue.key}</a>
                <span class="hit"><a class="title" href="${base(c)}/issue/${h.issue.key}">${h.issue.title}</a>${h.snippet ? html`<span class="snippet">${snippet(h.snippet)}</span>` : ""}</span>
                ${statePill(h.issue.state)}</li>`,
                    )}</ul>`
        }`,
    );
}

export function viewsPage(c: Chrome, views: ViewJson[]): string {
    return layout(
        "Views",
        c,
        html`<h1>Views</h1>
        <p class="muted">Saved filters. Save one from any issue list.</p>
        ${
            views.length === 0
                ? html`<p class="empty">No saved views yet.</p>`
                : html`<ul class="rows" data-list>${views.map(
                      (
                          v,
                      ) => html`<li class="row" data-nav data-href="${base(c)}/issues?${v.filters}"><a class="title" href="${base(c)}/issues?${v.filters}">${v.name}</a>
                <code class="small">${v.filters}</code> ${v.shared ? html`<span class="badge">shared by @${v.owner}</span>` : ""}
                ${v.mine || isAdmin(c) ? opForm(c, "deleteView", hidden("view", v.id), "Delete", { cls: "inline quiet" }) : ""}</li>`,
                  )}</ul>`
        }`,
        { section: "views" },
    );
}

export function agentsPage(c: Chrome, agents: AgentWork["agents"], members: MemberJson[]): string {
    return layout(
        "Agents",
        c,
        html`<h1>Agents</h1>
        <p class="muted">Coding agents work through the same API as people. Each one has its own account and tokens; it claims an agent-ready issue, and nobody else can take it while it works.</p>
        ${agents.length === 0 ? html`<p class="empty">No agents yet.${isAdmin(c) ? html` Add one in <a href="${base(c)}/settings#agents">Settings</a>.` : ""}</p>` : agentLane(c, agents)}
        <h2>Accounts</h2>
        <ul class="plain">${members.filter((m) => m.kind === "agent").map((m) => html`<li>@${m.handle} · ${m.name}${m.disabled ? html` <span class="badge">disabled</span>` : ""}</li>`)}</ul>`,
        { section: "agents" },
    );
}

function tokenTable(c: Chrome, tokens: TokenJson[]): Html {
    if (tokens.length === 0) return html`<p class="empty">No tokens.</p>`;
    return html`<div class="table"><table><thead><tr><th>Label</th><th>For</th><th>Scopes</th><th>Teams</th><th>Last used</th><th></th></tr></thead><tbody>${tokens.map(
        (
            t,
        ) => html`<tr><td>${t.label}</td><td>@${t.user}</td><td>${t.scopes.join(", ")}</td><td>${t.teams?.join(", ") ?? "all"}</td><td>${when(t.lastUsedAt) || "never"}</td>
            <td>${opForm(c, "revokeToken", hidden("token", t.id), "Revoke", { cls: "inline quiet" })}</td></tr>`,
    )}</tbody></table></div>`;
}

function tokenForm(c: Chrome, forAgents: MemberJson[] | null): Html {
    return opForm(
        c,
        "createToken",
        [
            forAgents
                ? select(
                      "user",
                      forAgents.map((m): [string, string] => [m.handle, `@${m.handle}`]),
                      forAgents[0]?.handle ?? "",
                      "Agent",
                  )
                : "",
            html`<label>Label <input name="label" required maxlength="80" placeholder="${forAgents ? "CI runner" : "My laptop"}"></label>`,
            html`<fieldset><legend>Scopes</legend>${SCOPES.filter((s) =>
                forAgents ? s !== "admin" : c.viewer?.scopes.includes(s),
            ).map(
                (s) =>
                    html`<label class="check"><input type="checkbox" name="scopes" value="${s}"${on(s === "read" || (forAgents !== null && ["comment", "claim"].includes(s)), "checked")}> ${s}</label>`,
            )}</fieldset>`,
            html`<label>Only these teams (comma-separated keys; empty for all) <input name="teams" placeholder="ENG,WEB"></label>`,
            html`<label>Expires after (days; empty for never) <input type="number" name="expiresInDays" min="1" max="3650"></label>`,
        ],
        "Create token",
        { cls: "stack" },
    );
}

export function mePage(c: Chrome, tokens: TokenJson[]): string {
    const mine = tokens.filter((t) => t.user === c.viewer?.handle);
    return layout(
        "Your account",
        c,
        html`<h1>${c.viewer?.name ?? ""} <span class="muted">@${c.viewer?.handle ?? ""}</span></h1>
        <p class="muted">${c.viewer?.email ?? ""} · ${c.viewer?.role ?? ""}</p>
        <div class="grid">
          <section class="card"><h2>Name</h2>${opForm(c, "updateProfile", html`<label>Name <input name="name" value="${c.viewer?.name ?? ""}" required maxlength="80"></label>`, "Save", { cls: "stack" })}</section>
          <section class="card"><h2>Password</h2>${opForm(
              c,
              "updateProfile",
              [
                  html`<label>Current password <input type="password" name="currentPassword" autocomplete="current-password" required></label>`,
                  html`<label>New password <input type="password" name="password" autocomplete="new-password" minlength="10" required></label>`,
              ],
              "Change password",
              { cls: "stack" },
          )}</section>
        </div>
        <h2>Your API tokens</h2>
        <p class="muted">For the issuefold CLI or an MCP client on your machine. A token acts as you, with only the scopes and teams you give it.</p>
        ${tokenTable(c, mine)}
        <details><summary>New token</summary>${tokenForm(c, null)}</details>`,
    );
}

export function settingsPage(
    c: Chrome,
    d: {
        members: MemberJson[];
        teams: TeamJson[];
        templates: Record<string, TemplateJson[]>;
        labels: LabelJson[];
        tokens: TokenJson[];
        repos: RepoJson[];
        audit: AuditJson[];
    },
): string {
    const people = d.members.filter((m) => m.kind === "person");
    const agents = d.members.filter((m) => m.kind === "agent");
    const roleForm = (m: MemberJson) =>
        opForm(
            c,
            "updateMember",
            [
                hidden("user", m.handle),
                select(
                    "role",
                    (m.kind === "agent" ? ["member", "viewer"] : ["admin", "member", "viewer"]).map(
                        (r): [string, string] => [r, r],
                    ),
                    m.role,
                    "Role",
                ),
            ],
            "Save",
            { cls: "inline", auto: true },
        );
    const toggle = (m: MemberJson) =>
        opForm(
            c,
            "updateMember",
            [hidden("user", m.handle), hidden("disabled", m.disabled ? "false" : "true")],
            m.disabled ? "Enable" : "Disable",
            { cls: "inline quiet" },
        );
    return layout(
        "Settings",
        c,
        html`<h1>Settings</h1>
        <nav class="tabs" aria-label="Settings sections"><a href="#people">People</a><a href="#agents">Agents</a><a href="#teams">Teams</a><a href="#labels">Labels</a><a href="#github">GitHub</a><a href="#audit">Audit log</a></nav>

        <section id="people"><h2>People</h2>
        <div class="table"><table><thead><tr><th>Name</th><th>Email</th><th>Role</th><th></th></tr></thead><tbody>${people.map(
            (
                m,
            ) => html`<tr><td>${m.name} <span class="muted">@${m.handle}</span>${m.disabled ? html` <span class="badge">disabled</span>` : ""}${m.hasPassword ? "" : html` <span class="badge">no password yet</span>`}</td>
                <td>${m.email ?? ""}</td><td>${roleForm(m)}</td>
                <td>${toggle(m)} ${opForm(c, "resetPassword", hidden("user", m.handle), "New sign-in link", { cls: "inline quiet" })}</td></tr>`,
        )}</tbody></table></div>
        <details><summary>Add a person</summary>${opForm(
            c,
            "invitePerson",
            [
                html`<label>Name <input name="name" required maxlength="80"></label>`,
                html`<label>Email <input type="email" name="email" required maxlength="254"></label>`,
                select(
                    "role",
                    [
                        ["member", "member"],
                        ["viewer", "viewer"],
                        ["admin", "admin"],
                    ],
                    "member",
                    "Role",
                ),
            ],
            "Add and get a sign-in link",
            { cls: "stack" },
        )}</details></section>

        <section id="agents"><h2>Agents</h2>
        <p class="muted">An agent has its own account and works only through API tokens. Give it the read, comment and claim scopes to pick up agent-ready issues; add write to let it create and edit issues.</p>
        <div class="table"><table><thead><tr><th>Agent</th><th>Role</th><th></th></tr></thead><tbody>${agents.map(
            (m) =>
                html`<tr><td>${m.name} <span class="muted">@${m.handle}</span>${m.disabled ? html` <span class="badge">disabled</span>` : ""}</td><td>${roleForm(m)}</td><td>${toggle(m)}</td></tr>`,
        )}</tbody></table></div>
        <div class="grid">
          <details class="card"><summary>Add an agent</summary>${opForm(
              c,
              "createAgent",
              [
                  html`<label>Handle <input name="handle" required maxlength="40" placeholder="build-agent"></label>`,
                  html`<label>Name <input name="name" required maxlength="80" placeholder="Coding agent on the build box"></label>`,
                  html`<label>Private teams it joins (comma-separated keys) <input name="teams"></label>`,
              ],
              "Add agent",
              { cls: "stack" },
          )}</details>
          ${
              agents.length > 0
                  ? html`<details class="card"><summary>Token for an agent</summary>${tokenForm(
                        c,
                        agents.filter((a) => !a.disabled),
                    )}</details>`
                  : ""
          }
        </div>
        <h3>All tokens</h3>${tokenTable(c, d.tokens)}</section>

        <section id="teams"><h2>Teams</h2>
        ${d.teams.map(
            (
                t,
            ) => html`<details class="card"><summary><strong>${t.name}</strong> <span class="key">${t.key}</span> ${t.private ? html`<span class="badge">private</span>` : ""}</summary>
                <div class="grid">
                  ${opForm(c, "updateTeam", [hidden("team", t.key), html`<label>Name <input name="name" value="${t.name}" maxlength="80"></label>`, html`<label class="check">${hidden("private", "false")}<input type="checkbox" name="private" value="true"${on(t.private, "checked")}> Private</label>`], "Save", { cls: "stack" })}
                  ${opForm(c, "updateTeam", [hidden("team", t.key), html`<label>Cycle length in weeks (0 for none) <input type="number" name="cycleWeeks" min="0" max="8" value="${t.cycles?.weeks ?? 0}"></label>`, html`<label>First cycle starts <input type="date" name="cycleStart" value="${t.cycles?.start ?? ""}"></label>`], "Save cycles", { cls: "stack" })}
                  ${opForm(c, "updateTeam", [hidden("team", t.key), html`<label>Hours a claim lasts without an update (0 for no limit) <input type="number" name="claimHours" min="0" max="720" value="${t.claimHours}"></label>`], "Save", { cls: "stack" })}
                </div>
                <h3>Members</h3>
                <ul class="plain">${t.members.map((h) => html`<li>@${h} ${opForm(c, "removeTeamMember", [hidden("team", t.key), hidden("user", h)], "Remove", { cls: "inline quiet" })}</li>`)}</ul>
                ${opForm(
                    c,
                    "addTeamMember",
                    [
                        hidden("team", t.key),
                        select(
                            "user",
                            d.members.map((m): [string, string] => [m.handle, `@${m.handle}`]),
                            "",
                            "Add",
                        ),
                    ],
                    "Add member",
                    { cls: "row-form" },
                )}
                <h3>Workflow</h3>
                <ol class="plain">${t.states.map(
                    (
                        s,
                    ) => html`<li>${statePill(s)} <span class="muted small">${s.type}, ${s.issues} issues</span>
                    ${opForm(
                        c,
                        "deleteState",
                        [
                            hidden("team", t.key),
                            hidden("state", s.name),
                            select(
                                "moveTo",
                                t.states
                                    .filter((x) => x.name !== s.name)
                                    .map((x): [string, string] => [x.name, x.name]),
                                "",
                                "Move its issues to",
                            ),
                        ],
                        "Delete",
                        { cls: "inline quiet" },
                    )}</li>`,
                )}</ol>
                ${opForm(
                    c,
                    "createState",
                    [
                        hidden("team", t.key),
                        html`<label>Name <input name="name" required maxlength="40"></label>`,
                        select(
                            "type",
                            STATE_TYPES.map((x): [string, string] => [x, x]),
                            "started",
                            "Type",
                        ),
                        html`<label>Position <input type="number" name="position" min="1" max="100"></label>`,
                    ],
                    "Add state",
                    { cls: "row-form" },
                )}
                <h3>Templates</h3>
                ${
                    (d.templates[t.key] ?? []).length === 0
                        ? html`<p class="empty">None yet. A template is what a new issue starts with: a description, acceptance criteria, a priority and labels.</p>`
                        : html`<ul class="plain">${(d.templates[t.key] ?? []).map(
                              (tpl) =>
                                  html`<li><a href="${base(c)}/new?team=${encodeURIComponent(t.key)}&amp;template=${encodeURIComponent(tpl.name)}">${tpl.name}</a>${tpl.agentReady ? html` <span class="badge">agent-ready</span>` : ""}
                        ${opForm(c, "deleteTemplate", [hidden("team", t.key), hidden("template", tpl.name)], "Delete", { cls: "inline quiet" })}</li>`,
                          )}</ul>`
                }
                <details><summary>New template</summary>${opForm(
                    c,
                    "createTemplate",
                    [
                        hidden("team", t.key),
                        html`<label>Name <input name="name" required maxlength="80" placeholder="Bug report"></label>`,
                        html`<label>Description (Markdown) <textarea name="description" rows="6"></textarea></label>`,
                        html`<label>Acceptance criteria (Markdown) <textarea name="acceptance" rows="4"></textarea></label>`,
                        select(
                            "priority",
                            PRIORITIES.map((p): [string, string] => [
                                p,
                                PRIORITY_LABELS[p] as string,
                            ]),
                            "none",
                            "Priority",
                        ),
                        d.labels.length > 0
                            ? html`<label>Labels <select name="labels" multiple size="${Math.min(d.labels.length, 6)}">${d.labels.map((l) => html`<option value="${l.name}">${l.name}</option>`)}</select></label>`
                            : "",
                        html`<label class="check">${hidden("agentReady", "false")}<input type="checkbox" name="agentReady" value="true"> Agent-ready</label>`,
                    ],
                    "Add template",
                    { cls: "stack" },
                )}</details>
            </details>`,
        )}
        <details><summary>New team</summary>${opForm(
            c,
            "createTeam",
            [
                html`<label>Key (2 to 7 capitals, such as ENG) <input name="key" required maxlength="7" pattern="[A-Za-z][A-Za-z0-9]{1,6}"></label>`,
                html`<label>Name <input name="name" required maxlength="80"></label>`,
                html`<label class="check">${hidden("private", "false")}<input type="checkbox" name="private" value="true"> Private</label>`,
            ],
            "Create team",
            { cls: "stack" },
        )}</details></section>

        <section id="labels"><h2>Labels</h2>
        <ul class="plain">${d.labels.map((l) => html`<li>${labelPill(l.name, d.labels)} <span class="muted small">${l.issues} issues</span> ${opForm(c, "deleteLabel", hidden("label", l.name), "Delete", { cls: "inline quiet" })}</li>`)}</ul>
        ${opForm(c, "createLabel", [html`<label>Name <input name="name" required maxlength="40"></label>`, html`<label>Colour <input type="color" name="color" value="#5e6ad2"></label>`], "Add label", { cls: "row-form" })}</section>

        <section id="github"><h2>GitHub</h2>
        <p class="muted">Branches and pull requests that mention an issue key (such as ENG-12) in their name, title or description link to the issue. An opened pull request starts the issue and a merged one finishes it, unless you turn that off. Pull requests from forks link but move nothing until they are merged.</p>
        ${
            d.repos.length === 0
                ? html`<p class="empty">No linked repositories.</p>`
                : html`<div class="table"><table><thead><tr><th>Repository</th><th>Webhook</th><th>On open</th><th>On merge</th><th>Last delivery</th><th></th></tr></thead><tbody>${d.repos.map(
                      (
                          r,
                      ) => html`<tr><td>${r.fullName}${r.teams ? html` <span class="muted small">(${r.teams.join(", ")})</span>` : ""}</td><td><code class="small">${r.webhookUrl}</code></td>
                <td>${opForm(
                    c,
                    "updateRepo",
                    [
                        hidden("repo", r.id),
                        select(
                            "onOpen",
                            [
                                ["started", "start the issue"],
                                ["none", "nothing"],
                            ],
                            r.onOpen,
                            "On open",
                        ),
                    ],
                    "Save",
                    { cls: "inline", auto: true },
                )}</td>
                <td>${opForm(
                    c,
                    "updateRepo",
                    [
                        hidden("repo", r.id),
                        select(
                            "onMerge",
                            [
                                ["done", "finish the issue"],
                                ["none", "nothing"],
                            ],
                            r.onMerge,
                            "On merge",
                        ),
                    ],
                    "Save",
                    { cls: "inline", auto: true },
                )}</td>
                <td>${when(r.lastDeliveryAt) || "never"}</td><td>${opForm(c, "unlinkRepo", hidden("repo", r.id), "Unlink", { cls: "inline quiet" })}</td></tr>`,
                  )}</tbody></table></div>`
        }
        ${opForm(c, "linkRepo", [html`<label>Repository (owner/name) <input name="fullName" required maxlength="140" placeholder="acme/web"></label>`, html`<label>Only issues of these teams (comma-separated keys; empty for all) <input name="teams"></label>`], "Link repository", { cls: "row-form" })}</section>

        <section id="audit"><h2>Audit log</h2>
        <div class="table"><table><thead><tr><th>When</th><th>Who</th><th>What</th><th>Target</th><th>IP</th></tr></thead><tbody>${d.audit.map(
            (a) =>
                html`<tr><td>${when(a.at)}</td><td>${a.actor}</td><td><code>${a.action}</code></td><td>${a.target}</td><td class="small">${a.ip ?? ""}</td></tr>`,
        )}</tbody></table></div></section>`,
        { section: "settings" },
    );
}
