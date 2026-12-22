# issuefold

**An issue tracker you host yourself, where coding agents pick up, update and close issues through the same API people use.**

Teams plan work in issues, and more and more of that work is now done by coding agents. Hosted trackers treat an agent as an integration bolted onto a person's account, so you can't see which agent is on what, two agents can grab the same issue, and their tokens can do anything their owner can. issuefold makes agents first-class members: each has its own account and scoped tokens, takes only issues marked ready for it, claims one so no other agent can, and shows up on the board in its own lane with its branch and pull request. People get a fast, keyboard-first tracker on their own server: one process and one SQLite file.

> **Early development.** Everything below is built and covered by tests, but issuefold has not yet run with a real team, a real GitHub repository or a real Linear account. GitHub sync and both importers are tested against payloads shaped like the ones GitHub and Linear document, not against live services. Try it on a copy of your data, and keep the dry runs on.

## What works today

- **Issues.** Workspaces with teams; each team has its own workflow of states (backlog, not started, started, done, canceled), and issue keys like `ENG-12`. Issues have a title, a Markdown description, priority, estimate, labels, assignee, due date, sub-issues, and relations (blocks, blocked by, duplicates, related). Comments, and a full history of every change. An issue can move to another team: it gets the next key there (ENG-12 becomes WEB-4), keeps its state by name or kind, and its old key, in links and in branch names, still leads to it. It leaves its cycle, since cycles belong to a team, and a claimed issue moves only once the claim is released.
- **Templates.** Each team can keep issue templates, such as a bug report or an agent task: a description, acceptance criteria, a priority, labels and whether new issues are agent-ready. The new issue page offers them and fills its form from the one you pick; the API, the CLI and MCP clients pass `template` to `createIssue`, and whatever the call sets itself wins. Admins add and remove templates in **Settings → Teams**.
- **Projects and cycles.** Projects with milestones and progress. Cycles of one to eight weeks per team; when a cycle ends, its unfinished issues roll over into the next one on their own.
- **Search and views.** Full-text search over titles, descriptions and acceptance criteria (SQLite FTS5, with stemming and prefixes), and saved filters you keep to yourself or share.
- **Agents as teammates.** Agent accounts with their own API tokens, limited by scope and by team. Issues marked **agent-ready** carry acceptance criteria; an agent claims one atomically (of any number of agents at once, exactly one wins) for as long as it keeps updating it, works on it, records its branch and pull request, and closes it or gives it back with a note. Every board has an **agent lane**: which agent is on what, when it last did something, and its branch and PR.
- **API first.** Every page is drawn from the JSON API in [`openapi.json`](openapi.json). The `issuefold` CLI and the MCP server (stdio and HTTP) use the same operations, generated from one table. Every change can run as a dry run.
- **GitHub sync.** Link a repository: branches and pull requests that mention an issue key link to it; an opened pull request starts the issue and a merge finishes it (both can be turned off). Webhooks are checked against a secret per repository.
- **Import** from Linear (its API, or a saved export) and from GitHub Issues, with a dry run first. Running an import again adds only what is new.
- **Fast pages.** Server-rendered, with one small script of our own for the command palette (Ctrl+K or ⌘K), keyboard shortcuts and drag and drop between columns. Every page also works without it. Light and dark, works on a phone. No third-party scripts, styles or fonts, no telemetry.
- **Operations.** One process, one SQLite file, `issuefold backup` and `issuefold restore`, `/healthz`, rate limits, CSRF protection, secure sessions, an audit log, a Dockerfile and a compose example.

## Quick start

With Docker:

```sh
# edit ISSUEFOLD_BASE_URL in compose.yaml, then:
docker compose up -d
docker compose exec issuefold node dist/bin.js create-workspace \
  --slug acme --name "Acme" --admin-email you@example.com --yes
```

The last command prints a `setupUrl`. Open it to choose your password, then add teams and people in **Settings**. Put a reverse proxy that serves HTTPS in front of port 8080.

From source, with Node.js 24.15 or newer (no runtime dependencies):

```sh
npm ci && npm run build
export ISSUEFOLD_BASE_URL=http://localhost:8080 ISSUEFOLD_DATA_DIR=./data
node dist/bin.js create-workspace --slug acme --name "Acme" --admin-email you@example.com --yes
node dist/bin.js create-team --workspace acme --key ENG --name "Engineering" --yes
node dist/bin.js serve
```

### Settings

All from the environment.

| Variable | Meaning |
|---|---|
| `ISSUEFOLD_BASE_URL` | The address people use, such as `https://issues.example.com`. Links and redirects use it, never the Host header; `https://` turns on secure cookies. Default `http://localhost:8080` |
| `ISSUEFOLD_DATA_DIR` | Where `issuefold.db` lives (default `./data`; `/data` in the container) |
| `ISSUEFOLD_HOST`, `ISSUEFOLD_PORT` | Where to listen (default `127.0.0.1:8080`; `0.0.0.0:8080` in the container) |
| `ISSUEFOLD_TRUST_PROXY` | Set to `1` behind a reverse proxy, so rate limits see each visitor's address (the last entry of X-Forwarded-For) instead of the proxy's |
| `ISSUEFOLD_URL`, `ISSUEFOLD_TOKEN` | For the CLI and the stdio MCP server: talk to a server instead of the local database. `ISSUEFOLD_TOKEN_FILE` reads the token from a file |

## Keyboard

| Keys | Does |
|---|---|
| Ctrl K or ⌘K | Command palette: go anywhere, find any issue by key or words |
| `/` | Search |
| `c` | New issue |
| `j` / `k`, then Enter | Move through issues and open one |
| `[` / `]` | On a board: move the selected card to the previous or next column |
| `e`, `m`, `s` | On an issue: edit, comment, change the status |
| `g` then `i`, `l`, `b`, `y`, `p`, `v`, `a`, `s` | My issues, list, board, cycles, projects, views, agents, settings |
| `?` | All shortcuts |

## Connecting an agent

Any MCP client can work through issuefold, such as coding agents and desktop assistants.

1. In **Settings → Agents**, add an agent (say `build-agent`) and create a token for it. Give it `read`, `comment` and `claim` to work on agent-ready issues; add `write` if it should also create and edit issues. Limit it to some teams if you like. The token is shown once.
2. Mark issues it may take as **agent-ready**, with acceptance criteria that say what done means.
3. Point the client at the MCP server.

Over HTTP (the server's `/mcp`, Streamable HTTP with JSON responses), in a client that takes a JSON configuration:

```json
{
  "mcpServers": {
    "issuefold": {
      "type": "http",
      "url": "https://issues.example.com/mcp",
      "headers": { "Authorization": "Bearer ifd_…" }
    }
  }
}
```

Over stdio, with issuefold built on the agent's machine, the client starts `issuefold mcp`, which calls the server with the token:

```json
{
  "mcpServers": {
    "issuefold": {
      "command": "node",
      "args": ["/opt/issuefold/dist/bin.js", "mcp", "--workspace", "acme"],
      "env": { "ISSUEFOLD_URL": "https://issues.example.com", "ISSUEFOLD_TOKEN": "ifd_…" }
    }
  }
}
```

`issuefold mcp` refuses to start without `ISSUEFOLD_URL` and a token. Only with `--operator`, on the server itself, does it open the local database as the operator, who sees and may change everything in every team: never give that to an agent you would not give the server to.

The tools are `list_issues`, `search_issues`, `get_issue`, `create_issue`, `update_issue`, `claim_issue`, `release_issue`, `close_issue`, `add_comment`, `add_relation`, `list_teams`, `list_templates`, `list_projects`, `list_cycles`, `list_agent_work` and `get_workspace`. Each call goes through the same API with the token's scopes and teams. **Every tool that changes something is a dry run unless it is called with `dryRun: false`**, and the server tells agents so when they connect. Tools that hand out credentials (tokens, sign-in links, webhook secrets) are not offered, and API tokens can't call them at all.

A typical loop: `list_issues` with `agentReady: true, claimed: false, open: true`; `get_issue` to read the acceptance criteria; `claim_issue` (a conflict means another agent got there first: pick another); `update_issue` with `branch` and `prUrl`; `add_comment` with progress (any update keeps the claim alive; one left without updates for the team's claim time, 24 hours by default, is released); `close_issue`, or `release_issue` with a comment saying why.

## GitHub sync

1. As an admin, open **Settings → GitHub** and link `owner/name`. You get a webhook address and a secret, shown once.
2. In the repository's settings, add a webhook with that payload URL, content type `application/json`, that secret, and the events **Pull requests**, **Branch or tag creation** and **Branch or tag deletion**.

Then:

- A branch, pull request title or description that mentions `ENG-12` (any case: `eng-12-fix-login` works) links to ENG-12. The issue page lists its branches and pull requests, and the agent lane shows them.
- An opened pull request moves its issues to the team's first started state, if they had not started. A merged one moves them to done, if they were not closed. Issues only ever move forward. Either rule can be turned off per repository.
- Pull requests from forks link but move nothing until they are merged: anyone can open one.
- A repository can be limited to some teams; keys of other teams are ignored.

## Importing

**From Linear.** issuefold reads Linear's GraphQL API, read-only: teams with their workflow states, labels, users (to match people), projects with milestones, and issues with their sub-issues, relations and comments.

```sh
issuefold create-workspace --slug acme --name "Acme" --admin-email you@example.com --yes
# invite your team first, so people are matched by email
export LINEAR_API_KEY=lin_api_…        # Linear: Settings, Security & access, personal API keys
issuefold import linear --workspace acme          # a dry run: reads everything, changes nothing, prints a report
issuefold import linear --workspace acme --yes    # the import
```

`--file export.json` imports a saved answer of the same queries instead. Issues keep their keys (APP-101 stays APP-101) when the number is free. Triage states become backlog states. A private Linear team whose key matches a public team here is refused, in the dry run too, so its issues can't become visible to everyone by accident: make the team private first, or pass `--merge-private-into-public`. People are matched by email; nobody gets an account or a role from an import, and people who are not members are listed in the report, kept as authors' names on issues and comments. Every comment of an issue comes over: an issue with more than 100 gets the rest page by page. Not imported yet: cycles, attachments and reactions.

**From GitHub Issues.** Save a repository's issues and comments with the GitHub CLI, then import them into a team:

```sh
gh api --paginate --slurp "repos/acme/web/issues?state=all&per_page=100" > issues.json
gh api --paginate --slurp "repos/acme/web/issues/comments?per_page=100" > comments.json
issuefold import github --workspace acme --team WEB --repo acme/web \
  --issues issues.json --comments comments.json          # dry run; add --yes to import
```

Pull requests in the list are skipped. Open issues go to the team's first open state; closed ones to done, or canceled if they were closed as not planned. Labels keep their colours, milestones become milestones of a project named after the repository, and people are matched by handle (their GitHub login). Each issue's description ends with a link to the original.

## The API and the CLI

Every page is drawn from the JSON API, and the same table of operations produces [`openapi.json`](openapi.json) (also served at `/openapi.json`), the router, the CLI commands and the MCP tools, so they can't drift apart.

```sh
issuefold ops                                                  # every operation
issuefold list-issues --workspace acme --team ENG --open true
issuefold update-issue --workspace acme --issue ENG-12 --state "In Review"         # dry run
issuefold update-issue --workspace acme --issue ENG-12 --state "In Review" --yes
issuefold update-team --workspace acme --team ENG --cycle-weeks 2 --yes
issuefold move-issue --workspace acme --issue ENG-12 --team WEB --yes                # now WEB-4
issuefold create-issue --workspace acme --team ENG --title "Search is slow" --template "Bug report" --yes
```

On the server, commands use the database directly as the operator. Elsewhere, create a token (**your name → API tokens**) and set `ISSUEFOLD_URL` and `ISSUEFOLD_TOKEN`. Over HTTP, send `Authorization: Bearer ifd_…` and add `?dryRun=true` to any change.

## Security model

**Who can do what.** Each workspace has *admins*, *members* and *viewers*. Viewers read and comment; members also create, edit, claim and close issues; admins also manage people, agents, teams, workflows, labels, GitHub links and the audit log. Agents are members or viewers, never admins. Workspaces are created and listed only with the CLI on the server.

**Tokens and scopes.** A token has scopes (`read`, `comment`, `claim`, `write`, `admin`) and can be limited to some teams and given an expiry. What it may do is the smaller of its scopes and its user's role, checked on every call, so a viewer's token never writes. With only `claim`, an agent can change the state, branch and pull request of issues it claimed, and nothing else. Admins create tokens for agents only, never for other people. Tokens can't create tokens, invite people, reset passwords or link repositories: those need a signed-in browser or the CLI on the server. Disabling a member stops their sessions and tokens at once.

**Claims.** A claim runs in one write transaction that takes SQLite's write lock before it reads, and its update only matches an unclaimed issue. Tests race eight agents in separate threads, each with its own database connection, over the same issues: each issue goes to exactly one. Issues that are not agent-ready, are closed, or are blocked by an open issue can't be claimed. Only the claimer or an admin can release a claim. A claim is a lease: every change or comment the agent makes on the issue renews it, and so does claiming it again. When a team's claim time (24 hours unless an admin sets another, or none) passes with no update, the claim is released, the issue goes back to not started, and the board marks it as a stale claim until another agent takes it.

**Private teams.** Their issues, cycles, comments and history are seen only by their members and admins, and look exactly like missing ones to everyone else: in pages, API answers, search, lists, relations, sub-issues, the agent lane, label counts, project progress and shared views. A public issue's history says "a hidden issue" instead of naming one, a relation to a hidden issue can't be removed by someone who can't see it, and the Linear importer won't pour a private team into a public one. Moving an issue out of a private team shows it to everyone who can see its new team, but its old key works only for people who can also see the private team, and its history says "another team" to everyone else. Webhook answers to GitHub count issues and never name them.

**GitHub webhooks.** Each linked repository has its own secret, and each delivery's HMAC-SHA256 signature is checked in constant time before anything in it is read. A delivery must also be about the linked repository. Repeated deliveries are ignored by their delivery ID and by a digest of their body, so a captured delivery can't be replayed under a new ID. Links in payloads are kept only if they point to github.com. Bad signatures are written to the audit log.

**Sign-in and sessions.** Passwords are hashed with scrypt; a wrong address takes as long as a wrong password. Sign-in is limited per address and per IP. New people and password resets get one-time links that last 7 days; opening one only shows a form. Sessions are random, last 30 days, live in `__Host-` cookies that are Secure, HttpOnly and SameSite=Lax, and are replaced on every sign-in. Changing a password ends every other session. Sessions, invite links and API tokens are stored only as SHA-256 hashes.

**Requests.** Every form carries a CSRF token tied to the browser and its session, and requests from other sites are refused; API changes with a browser session need that token in `x-csrf-token` and must be JSON. The Content-Security-Policy allows scripts and styles only from the server itself, never inline. Everything people and agents write (titles, Markdown, comments, labels, names, imported text) is escaped; Markdown links are kept only for http, https and mailto. The MCP endpoint refuses browser requests from other origins. Links and redirects are built from `ISSUEFOLD_BASE_URL`, and redirects only go to pages of the same workspace.

**Rate limits** per token, per signed-in person (for changes), per IP for sign-in and setup links, and per IP for webhooks. The audit log records sign-ins and failures, invitations, role changes, tokens, team changes, GitHub links, bad webhook signatures, imports and deletions.

**What it does not do yet.**

- Rate limits live in memory and start again when the server restarts.
- No single sign-on, two-factor sign-in or email; sign-in links are handed over by an admin.
- Backups contain everything, including password hashes and webhook secrets. Keep them as private as the server.

Report vulnerabilities privately; see [SECURITY.md](SECURITY.md).

## What is missing

Not built yet: notifications (email or in-app), mentions, file attachments, custom fields, triage rules, SLAs, roadmaps across projects, initiatives, insights and charts, Slack and other integrations, outgoing webhooks, real-time updates between open pages, archived issues, single sign-on, translations, and importing cycles from Linear.

## How it is built

TypeScript on Node.js 24.15 or newer with `node:sqlite`, and no runtime dependencies. `src/operations.ts` lists every API operation once; the router, `openapi.json`, the CLI and the MCP tools come from it. `src/core/` holds the rules and every SQL query; `src/web.ts` serves the pages, forms, sign-in, the API, MCP over HTTP and webhooks; `src/island.ts` is the only browser script; `src/importer/` reads Linear and GitHub.

## Tests

```sh
npm ci
npm run check   # lint, typecheck, tests and build
```

The tests drive the server's request handler directly (no ports): workflow rules, claims raced across threads, cycle roll-over, roles and token scopes, private teams across every answer and page, webhook signatures, replays and linking on recorded-shape payloads, both importers as dry runs and for real, search, the MCP server over stdio and HTTP through the same API, Markdown and page escaping, CSRF, sessions, the CLI, and a backup and restore round trip.

## License

[AGPL-3.0-only](LICENSE).
