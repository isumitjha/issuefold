import { describe, expect, it } from "vitest";
import { LocalClient } from "../src/client.ts";
import { McpServer } from "../src/mcp.ts";
import { Browser, OPERATOR, signIn, world } from "./helpers.ts";

const W = { workspace: "acme" };

const BUG = {
    ...W,
    team: "ENG",
    name: "Bug report",
    description: "## Steps\n\n1.\n\n## Expected",
    acceptance: "- [ ] A test reproduces it",
    priority: "high",
    labels: ["bug"],
};

describe("issue templates", () => {
    it("fill in what a new issue does not set, and the issue's history names the template", () => {
        const w = world();
        const made = w.call(w.session("ada"), "createTemplate", { ...BUG, agentReady: true });
        expect(made.status, JSON.stringify(made.data)).toBe(201);
        expect(made.data.template).toMatchObject({ name: "Bug report", agentReady: true });
        const ben = w.session("ben");
        const issue = w.call(ben, "createIssue", {
            ...W,
            team: "ENG",
            title: "Search is slow",
            template: "bug REPORT",
        }).data.issue;
        expect(issue).toMatchObject({
            description: BUG.description,
            acceptance: BUG.acceptance,
            priority: "high",
            labels: ["bug"],
            agentReady: true,
        });
        expect(w.call(ben, "getIssue", { ...W, issue: issue.key }).data.history[0]).toMatchObject({
            kind: "created",
            detail: { template: "Bug report" },
        });
        // What the call sets wins.
        const own = w.call(ben, "createIssue", {
            ...W,
            team: "ENG",
            title: "Typo",
            template: "Bug report",
            priority: "low",
            labels: ["feature"],
            agentReady: false,
        }).data.issue;
        expect(own).toMatchObject({ priority: "low", labels: ["feature"], agentReady: false });
        expect(own.description).toBe(BUG.description);
        // Taking the template's criteria away from an agent-ready issue is refused.
        expect(
            w.call(ben, "createIssue", {
                ...W,
                team: "ENG",
                title: "No criteria",
                template: "Bug report",
                acceptance: "",
            }).status,
        ).toBe(400);
        expect(
            w.call(ben, "createIssue", { ...W, team: "ENG", title: "x", template: "Nope" }).data
                .error,
        ).toBe("ENG has no template called Nope");
    });

    it("are managed by admins, checked when made, and belong to one team", () => {
        const w = world();
        const ada = w.session("ada");
        expect(w.call(w.session("ben"), "createTemplate", BUG).status).toBe(403);
        expect(w.call(w.token("ada", ["read", "write"]), "createTemplate", BUG).status).toBe(403);
        expect(w.call(ada, "createTemplate", BUG).status).toBe(201);
        expect(w.call(ada, "createTemplate", { ...BUG, name: "bug report" }).status).toBe(409);
        expect(
            w.call(ada, "createTemplate", { ...BUG, name: "Other", labels: ["nope"] }).status,
        ).toBe(400);
        expect(
            w.call(ada, "createTemplate", {
                ...BUG,
                name: "Agent",
                acceptance: "",
                agentReady: true,
            }).status,
        ).toBe(400);
        // Another team doesn't have it.
        expect(
            w.call(ada, "createIssue", { ...W, team: "SEC", title: "x", template: "Bug report" })
                .status,
        ).toBe(400);
        // A label deleted later is left out; the rest of the template still applies.
        w.call(ada, "deleteLabel", { ...W, label: "bug" });
        const issue = w.call(ada, "createIssue", {
            ...W,
            team: "ENG",
            title: "After the label went",
            template: "Bug report",
        }).data.issue;
        expect([issue.labels, issue.priority]).toEqual([[], "high"]);
        expect(
            w.call(w.session("ben"), "listTemplates", { ...W, team: "ENG" }).data.templates,
        ).toEqual([
            {
                name: "Bug report",
                description: BUG.description,
                acceptance: BUG.acceptance,
                priority: "high",
                labels: [],
                agentReady: false,
            },
        ]);
        expect(
            w.call(ada, "deleteTemplate", { ...W, team: "ENG", template: "Bug report" }).status,
        ).toBe(200);
        expect(
            w.call(ada, "deleteTemplate", { ...W, team: "ENG", template: "Bug report" }).status,
        ).toBe(404);
        expect(w.call(ada, "listTemplates", { ...W, team: "ENG" }).data.templates).toEqual([]);
        expect(issue.description).toBe(BUG.description);
    });

    it("of a private team are seen only by its members", () => {
        const w = world();
        w.call(OPERATOR, "createTemplate", { ...BUG, team: "SEC", name: "Incident" });
        expect(w.call(w.session("ben"), "listTemplates", { ...W, team: "SEC" }).status).toBe(404);
        expect(
            w.call(w.session("ben"), "createIssue", {
                ...W,
                team: "SEC",
                title: "x",
                template: "Incident",
            }).status,
        ).toBe(404);
        expect(
            w.call(w.session("dee"), "listTemplates", { ...W, team: "SEC" }).data.templates,
        ).toHaveLength(1);
    });

    it("are offered to MCP clients, which create issues from them", async () => {
        const w = world();
        w.call(OPERATOR, "createTemplate", BUG);
        const mcp = new McpServer(new LocalClient(w.app.api), "acme");
        const call = async (name: string, args: Record<string, unknown>) => {
            const r = (await mcp.handle({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name, arguments: args },
            })) as { result: { content: { text: string }[] } };
            return JSON.parse(r.result.content[0]?.text as string);
        };
        expect((await call("list_templates", { team: "ENG" })).templates[0].name).toBe(
            "Bug report",
        );
        const made = await call("create_issue", {
            team: "ENG",
            title: "From an agent",
            template: "Bug report",
            dryRun: false,
        });
        expect(made.issue).toMatchObject({ priority: "high", acceptance: BUG.acceptance });
    });

    it("pre-fill the new issue form, escaped, and are managed in the settings", async () => {
        const w = world();
        w.call(OPERATOR, "createTemplate", {
            ...BUG,
            name: "Odd <b>name</b>",
            description: "</textarea><script>alert(1)</script>",
            agentReady: true,
        });
        const b = new Browser(w.app);
        await signIn(b, w, "ben");
        await b.get("/acme/new");
        expect(b.lastHtml).toContain(
            'href="/acme/new?team=ENG&amp;template=Odd%20%3Cb%3Ename%3C%2Fb%3E"',
        );
        expect(b.lastHtml).toContain("Odd &lt;b&gt;name&lt;/b&gt;");
        await b.get("/acme/new?team=eng&template=odd%20%3Cb%3Ename%3C%2Fb%3E");
        expect(b.lastHtml).toContain(
            "&lt;/textarea&gt;&lt;script&gt;alert(1)&lt;/script&gt;</textarea>",
        );
        expect(b.lastHtml).not.toContain("<script>alert");
        expect(b.lastHtml).toContain('<option value="high" selected>');
        expect(b.lastHtml).toContain('<option value="bug" selected>');
        expect(b.lastHtml).toMatch(/name="agentReady" value="true" checked/);
        // The form carries the text itself, not the template, so what the person changes wins.
        expect(b.lastHtml).not.toContain('name="template"');
        // An unknown template just shows the empty form.
        expect((await b.get("/acme/new?team=ENG&template=Nope")).status).toBe(200);

        const admin = new Browser(w.app);
        await signIn(admin, w, "ada");
        await admin.get("/acme/settings");
        expect(admin.lastHtml).toContain('value="createTemplate"');
        expect(admin.lastHtml).toContain("Odd &lt;b&gt;name&lt;/b&gt;");
        const res = await admin.act(
            "createTemplate",
            { team: "ENG", name: "Agent task", acceptance: "- [ ] Tests pass", agentReady: "true" },
            "/acme/settings",
        );
        expect(res.status).toBe(303);
        expect(
            w
                .call(OPERATOR, "listTemplates", { ...W, team: "ENG" })
                .data.templates.map((t: { name: string }) => t.name),
        ).toEqual(["Agent task", "Odd <b>name</b>"]);
    });
});
