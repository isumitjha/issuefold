# Changelog

Notable changes to this project. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.0]

### Added

- Issue templates per team: a description, acceptance criteria, priority, labels and agent-ready, offered on the new issue page and as `template` when creating an issue through the API, the CLI or the MCP tool `create_issue`; `list_templates` lists them. Admins manage them in the settings. Templates of a private team are seen only by its members.
- Moving an issue to another team, from the issue page, the API or `issuefold move-issue`. It gets the new team's next key and keeps its state by name or kind; its old key still finds it, also in GitHub branch names and pull requests. A private team's old keys work only for people who can see that team, and the move is in the audit log.
- `issuefold import linear` reads every comment of an issue from Linear's API, page by page, instead of only the first 100.

## [0.1.0]

### Added

- Workspaces with teams, each with its own workflow of states (backlog, not started, started, done, canceled) and issue keys such as `ENG-12`.
- Issues with a Markdown description, priority, estimate, labels, assignee, due date, sub-issues, relations (blocks, blocked by, duplicates, related), comments and a history of every change.
- Projects with milestones and progress, and cycles of one to eight weeks per team that roll unfinished issues over into the next cycle when one ends.
- Full-text search (SQLite FTS5) over titles, descriptions and acceptance criteria, and saved views, private or shared.
- Agent accounts with their own API tokens, limited by scope (`read`, `comment`, `claim`, `write`, `admin`) and by team. Agent-ready issues with acceptance criteria, atomic claims, release and close, and an agent lane on every board with each agent's issues, last update, branch and pull request.
- Claims are leases: one whose agent has not updated the issue for the team's claim time (24 hours by default) is released and the board marks it as stale.
- A JSON API described in `openapi.json`, generated from the same table of operations that the pages, the `issuefold` CLI and the MCP server use. Every change can run as a dry run.
- An MCP server over stdio and over HTTP at `/mcp`, with tools to list, search, create, update, claim, release, comment on and close issues, dry runs by default.
- GitHub sync: branches and pull requests that mention an issue key link to it; opened pull requests start issues and merged ones finish them, configurable per repository.
- `issuefold import linear` (from Linear's API or a saved export) and `issuefold import github` (from issues saved with `gh api`), each a dry run unless `--yes` is given.
- Server-rendered pages: my issues, team lists with filters, boards with drag and drop, cycles, issue pages, projects, search, views, agents, settings and your account. A command palette, keyboard shortcuts, light and dark, works on a phone.
- `issuefold backup` and `issuefold restore`, a health endpoint, a Dockerfile and a compose example.

### Security

- Token scopes can never exceed the role of the token's user; agents can never be admins; tokens can't create tokens or hand out other credentials.
- Private teams and everything in them look missing to everyone outside them, in pages, API answers, search, history and shared views.
- `issuefold mcp` acts as an API token's user; opening the local database as the operator needs `--operator`. The Linear importer refuses to merge a private team into a public one unless told to.
- GitHub webhooks are checked with a secret per repository before they are read, must be about the linked repository, and can't be replayed.
- Passwords hashed with scrypt; one-time setup links; `__Host-` cookies that are Secure, HttpOnly and SameSite=Lax; CSRF tokens on every form and session API call; a Content-Security-Policy with no inline scripts; rate limits; an audit log.
