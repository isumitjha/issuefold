import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/markdown.ts";
import { ANON, Browser, OPERATOR, signIn, world } from "./helpers.ts";

const W = { workspace: "acme" };
const XSS = '<script>alert("x")</script><img src=x onerror=alert(1)>';

describe("pages", () => {
    it("render every page through the API, with strict security headers", async () => {
        const w = world();
        w.call(OPERATOR, "updateTeam", { ...W, team: "ENG", cycleWeeks: 2 });
        const key = w.issue("ENG", "Make the board faster", {
            description: "**Fast** please",
            labels: ["bug"],
            agentReady: true,
            acceptance: "- [ ] under 100 ms\n- [x] measured",
        });
        const project = w.call(OPERATOR, "createProject", { ...W, name: "Speed" }).data.project.id;
        w.call(w.session("ada"), "createView", { ...W, name: "My bugs", filters: "label=bug" });
        w.call(w.token("bot1", ["read", "claim"]), "claimIssue", { ...W, issue: key });
        const b = new Browser(w.app);
        await signIn(b, w, "ada");
        for (const [path, text] of [
            ["/acme", "My issues"],
            ["/acme/team/ENG", "Make the board faster"],
            ["/acme/team/eng/board", "Agent lane"],
            ["/acme/team/ENG/cycles", "Cycle 1"],
            [`/acme/issue/${key}`, "<strong>Fast</strong>"],
            [`/acme/issue/${key}`, "☐ under 100 ms"],
            ["/acme/issues?label=bug", "Make the board faster"],
            ["/acme/new?team=ENG", "New issue"],
            ["/acme/projects", "Speed"],
            [`/acme/project/${project}`, "Milestones"],
            ["/acme/views", "My bugs"],
            ["/acme/search?q=board", "<mark>board</mark>"],
            ["/acme/agents", "@bot1"],
            ["/acme/me", "Your API tokens"],
            ["/acme/settings", "Audit log"],
        ] as const) {
            const res = await b.get(path);
            expect(res.status, path).toBe(200);
            expect(b.lastHtml, path).toContain(text);
            expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
            expect(res.headers.get("content-security-policy")).not.toContain("unsafe");
            expect(res.headers.get("x-frame-options")).toBe("DENY");
            expect(res.headers.get("strict-transport-security")).toContain("max-age");
            expect(res.headers.get("cache-control")).toBe("no-store");
        }
        expect((await b.get("/acme/issue/ENG-999")).status).toBe(404);
        expect((await b.get("/acme/team/NOPE")).status).toBe(404);
        expect((await b.get("/healthz")).status).toBe(200);
        expect((await b.get("/static/app.js")).headers.get("content-type")).toContain("javascript");
        expect((await b.get("/static/style.css")).headers.get("content-type")).toContain(
            "text/css",
        );
        expect((await b.get("/openapi.json")).status).toBe(200);
        expect((await new Browser(w.app).get("/")).headers.get("location")).toBe("/acme");
    });

    it("send people who are not signed in to the sign-in page, and keep them on this server", async () => {
        const w = world();
        const b = new Browser(w.app);
        const res = await b.get("/acme/team/ENG");
        expect(res.headers.get("location")).toBe("/acme/login?next=%2Facme%2Fteam%2FENG");
        await b.get("/acme/login?next=//evil.example/x");
        expect(b.lastHtml).toContain('name="next" value="/acme"');
        await b.get("/acme/login?next=/other-workspace");
        expect(b.lastHtml).toContain('name="next" value="/acme"');
    });

    it("show only what a viewer may do", async () => {
        const w = world();
        w.issue("ENG", "Look only");
        const b = new Browser(w.app);
        await signIn(b, w, "cy");
        await b.get("/acme/issue/ENG-1");
        expect(b.lastHtml).not.toContain('value="updateIssue"');
        expect(b.lastHtml).toContain('value="addComment"');
        expect((await b.get("/acme/settings")).status).toBe(403);
        const r = await b.act(
            "updateIssue",
            { issue: "ENG-1", priority: "urgent" },
            "/acme/issue/ENG-1",
        );
        expect(r.status).toBe(403);
    });
});

describe("sign-in and sessions", () => {
    it("signs in with a password through a one-time link, in __Host- cookies", async () => {
        const w = world();
        const link = w.call(OPERATOR, "resetPassword", { ...W, user: "ben" }).data.url as string;
        const token = /token=([\w-]+)/.exec(link)?.[1] as string;
        const b = new Browser(w.app);
        await b.get(`/acme/invite?token=${token}`);
        expect(b.lastHtml).toContain("ben@example.com");
        const short = await b.post("/acme/invite", { _csrf: b.csrf(), token, password: "short" });
        expect(short.status).toBe(400);
        const ok = await b.post("/acme/invite", {
            _csrf: b.csrf(),
            token,
            password: "a long enough password",
        });
        expect(ok.status).toBe(303);
        const cookie = ok.headers.getSetCookie().find((c) => c.startsWith("__Host-ifd_acme="));
        expect(cookie).toMatch(/HttpOnly; SameSite=Lax; Max-Age=\d+; Secure/);
        // The link works once.
        expect((await new Browser(w.app).get(`/acme/invite?token=${token}`)).status).toBe(400);
        const again = new Browser(w.app);
        await again.get("/acme/login");
        const bad = await again.post("/acme/login", {
            _csrf: again.csrf(),
            email: "ben@example.com",
            password: "wrong password!",
        });
        expect(bad.status).toBe(401);
        await again.get("/acme/login");
        const good = await again.post("/acme/login", {
            _csrf: again.csrf(),
            email: "BEN@example.com",
            password: "a long enough password",
            next: "/acme/agents",
        });
        expect([good.status, good.headers.get("location")]).toEqual([303, "/acme/agents"]);
    });

    it("refuses sign-in without the form's CSRF token, and slows down guessing", async () => {
        const w = world();
        const b = new Browser(w.app);
        await signIn(b, w, "ben");
        const fresh = new Browser(w.app, "198.51.100.99");
        expect(
            (
                await fresh.post("/acme/login", {
                    email: "ben@example.com",
                    password: "correct horse battery",
                })
            ).status,
        ).toBe(403);
        let last = 0;
        for (let i = 0; i < 12; i++) {
            await fresh.get("/acme/login");
            last = (
                await fresh.post("/acme/login", {
                    _csrf: fresh.csrf(),
                    email: "ben@example.com",
                    password: `guess ${i}`,
                })
            ).status;
        }
        expect(last).toBe(429);
        const failures = w
            .call(OPERATOR, "listAudit", { ...W, limit: 50 })
            .data.entries.filter((e: { action: string }) => e.action === "session.sign_in_failed");
        // Ten tries per address in 15 minutes: the sign-in above was one, so nine failures got in.
        expect(failures).toHaveLength(9);
    });

    it("ends other sessions when a password changes, and keeps this browser signed in", async () => {
        const w = world();
        const laptop = new Browser(w.app);
        await signIn(laptop, w, "ben");
        const phone = new Browser(w.app);
        await phone.get("/acme/login");
        await phone.post("/acme/login", {
            _csrf: phone.csrf(),
            email: "ben@example.com",
            password: "correct horse battery",
        });
        expect((await phone.get("/acme")).status).toBe(200);
        const wrong = await laptop.act(
            "updateProfile",
            { currentPassword: "not it", password: "a brand new password" },
            "/acme/me",
        );
        expect(wrong.status).toBe(403);
        const changed = await laptop.act(
            "updateProfile",
            { currentPassword: "correct horse battery", password: "a brand new password" },
            "/acme/me",
        );
        expect(changed.status).toBe(303);
        expect((await laptop.get("/acme")).status).toBe(200);
        expect((await phone.get("/acme")).status).toBe(303);
    });

    it("ends the session on sign-out and when a member is disabled", async () => {
        const w = world();
        const b = new Browser(w.app);
        await signIn(b, w, "ben");
        expect((await b.get("/acme")).status).toBe(200);
        w.call(OPERATOR, "updateMember", { ...W, user: "ben", disabled: true });
        expect((await b.get("/acme")).status).toBe(303);
        const c = new Browser(w.app);
        await signIn(c, w, "dee");
        await c.get("/acme");
        await c.post("/acme/logout", { _csrf: c.csrf() });
        expect((await c.get("/acme")).status).toBe(303);
    });
});

describe("CSRF", () => {
    it("refuses form posts without the page's token or from another site", async () => {
        const w = world();
        const b = new Browser(w.app);
        await signIn(b, w, "ben");
        await b.get("/acme");
        const form = { _op: "createIssue", team: "ENG", title: "Forged" };
        expect((await b.post("/acme/do", form)).status).toBe(403);
        expect((await b.post("/acme/do", { ...form, _csrf: "made-up" })).status).toBe(403);
        expect(
            (
                await b.post(
                    "/acme/do",
                    { ...form, _csrf: b.csrf() },
                    { origin: "https://evil.example" },
                )
            ).status,
        ).toBe(403);
        const ok = await b.post("/acme/do", { ...form, _csrf: b.csrf() });
        expect([ok.status, ok.headers.get("location")]).toEqual([303, "/acme/issue/ENG-1"]);
        // A token from another browser's page is no good either.
        const other = new Browser(w.app);
        await signIn(other, w, "dee");
        await other.get("/acme");
        expect((await b.post("/acme/do", { ...form, _csrf: other.csrf() })).status).toBe(403);
    });

    it("needs the x-csrf-token header and JSON for API changes made with a browser session", async () => {
        const w = world();
        w.issue("ENG", "Drag me");
        const b = new Browser(w.app);
        await signIn(b, w, "ben");
        await b.get("/acme/team/ENG/board");
        const patch = (
            headers: Record<string, string>,
            body = JSON.stringify({ state: "In Progress" }),
        ) => b.request("/api/workspaces/acme/issues/ENG-1", { method: "PATCH", headers, body });
        expect((await patch({ "content-type": "application/json" })).status).toBe(403);
        expect(
            (await patch({ "content-type": "text/plain", "x-csrf-token": b.csrf() })).status,
        ).toBe(415);
        expect(
            (
                await patch({
                    "content-type": "application/json",
                    "x-csrf-token": b.csrf(),
                    origin: "https://evil.example",
                })
            ).status,
        ).toBe(403);
        // What the board's drag and drop sends.
        const moved = await patch({ "content-type": "application/json", "x-csrf-token": b.csrf() });
        expect(moved.status).toBe(200);
        expect(
            ((await moved.json()) as { issue: { state: { name: string } } }).issue.state.name,
        ).toBe("In Progress");
        // GETs need no token, and API tokens need no CSRF header (browsers never send them).
        expect((await b.request("/api/workspaces/acme/issues")).status).toBe(200);
        const t = w.token("ben", ["read", "write"]);
        const api = await new Browser(w.app).request(
            "/api/workspaces/acme/issues/ENG-1?dryRun=true",
            {
                method: "PATCH",
                headers: { authorization: `Bearer ${t.token}`, "content-type": "application/json" },
                body: JSON.stringify({ priority: "low" }),
            },
        );
        expect(api.status).toBe(200);
        expect(((await api.json()) as { dryRun: boolean }).dryRun).toBe(true);
    });
});

describe("escaping", () => {
    it("renders Markdown without letting HTML, scripts or unsafe links through", () => {
        const out = renderMarkdown(
            `# Title\n\n${XSS}\n\n[click](javascript:alert(1)) [ok](https://example.com/a?b=1&c=2) <a href="x">x</a>\n\n\`<b>code</b>\`\n\n- [ ] <i>task</i>`,
        );
        expect(out).not.toMatch(/<script|<img|<a href="x"|href="javascript|<i>/);
        expect(out).toContain("&lt;script&gt;");
        expect(out).toContain(
            '<a href="https://example.com/a?b=1&amp;c=2" rel="nofollow ugc noopener noreferrer">ok</a>',
        );
        expect(out).toContain("<code>&lt;b&gt;code&lt;/b&gt;</code>");
        expect(out).toContain('<li class="task">☐ &lt;i&gt;task&lt;/i&gt;</li>');
    });

    it("keeps Markdown links only for http, https and mailto", () => {
        for (const url of [
            "javascript:alert`1`",
            "JaVaScRiPt:alert`1`",
            "data:text/html;base64,PHNjcmlwdD4=",
            "vbscript:msgbox",
            "//evil.example/x",
            "file:///etc/passwd",
        ]) {
            const out = renderMarkdown(`[click me](${url})`);
            expect(out, url).not.toContain("<a ");
            expect(out, url).toContain("[click me]");
        }
        for (const url of [
            "https://example.com/x",
            "http://example.com",
            "mailto:team@example.com",
        ])
            expect(renderMarkdown(`[ok](${url})`), url).toContain(`<a href="${url}"`);
    });

    it("escapes everything people and agents write, in every page", async () => {
        const w = world();
        const evil = `"><svg onload=alert(1)>${XSS}`;
        w.call(OPERATOR, "createLabel", { ...W, name: "x<b>y" });
        const key = w.issue("ENG", evil, {
            description: XSS,
            labels: ["x<b>y"],
            agentReady: true,
            acceptance: XSS,
        });
        w.call(OPERATOR, "createProject", { ...W, name: evil });
        w.call(OPERATOR, "createAgent", { ...W, handle: "evil", name: evil });
        const bot = w.token("evil", ["read", "comment", "claim"]);
        w.call(bot, "claimIssue", { ...W, issue: key });
        w.call(bot, "addComment", { ...W, issue: key, body: XSS });
        w.call(bot, "updateIssue", {
            ...W,
            issue: key,
            branch: "evil/branch",
            prUrl: 'https://github.com/acme/web/pull/1?x="><script>',
        });
        w.call(w.session("ada"), "createView", { ...W, name: evil, filters: "label=x<b>y" });
        const b = new Browser(w.app);
        await signIn(b, w, "ada");
        for (const path of [
            `/acme/issue/${key}`,
            "/acme/team/ENG",
            "/acme/team/ENG/board",
            "/acme/agents",
            "/acme/projects",
            "/acme/views",
            "/acme/search?q=svg",
            "/acme/settings",
            `/acme/search?q=${encodeURIComponent(XSS)}`,
        ]) {
            await b.get(path);
            expect(b.lastHtml, path).not.toMatch(/<script>alert|<img src=x|<svg onload|<b>y/);
        }
        // The API returns text as people wrote it; escaping is the page's job.
        expect(w.call(OPERATOR, "getIssue", { ...W, issue: key }).data.issue.title).toBe(evil);
        expect(w.call(ANON, "health").status).toBe(200);
    });
});
