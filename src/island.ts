// The only script, served from this server. Every page works without it; it adds the keyboard,
// the command palette, drag and drop on boards and a few conveniences. It builds DOM nodes
// with textContent only, never from HTML strings.

export const ISLAND = `"use strict";
(() => {
  const body = document.body;
  const ws = body.dataset.ws || "";
  const team = body.dataset.team || "";
  const csrf = (document.querySelector('meta[name="csrf-token"]') || {}).content || "";
  const root = "/" + ws;
  const go = (path) => { location.href = path; };
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };

  // Times as "5 min ago".
  const ago = (iso) => {
    const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
    if (!Number.isFinite(s)) return null;
    if (s < 60) return "just now";
    if (s < 3600) return Math.floor(s / 60) + " min ago";
    if (s < 86400) return Math.floor(s / 3600) + " h ago";
    return Math.floor(s / 86400) + " d ago";
  };
  for (const t of document.querySelectorAll("time[data-ago]")) {
    const text = ago(t.getAttribute("datetime"));
    if (text) { t.title = t.textContent; t.textContent = text; }
  }

  // Forms that save as soon as a choice changes.
  for (const f of document.querySelectorAll("form[data-autosubmit]")) {
    f.addEventListener("change", (e) => {
      const t = e.target;
      if (t.matches("select:not([multiple]), input[type=checkbox], input[type=date]")) f.requestSubmit();
    });
  }
  for (const f of document.querySelectorAll("form.confirm")) {
    f.addEventListener("submit", (e) => { if (!confirm("Delete this for good?")) e.preventDefault(); });
  }
  for (const i of document.querySelectorAll("input[data-select]")) i.addEventListener("focus", () => i.select());

  const api = (method, path, data) => fetch("/api/workspaces/" + encodeURIComponent(ws) + path, {
    method,
    credentials: "same-origin",
    headers: { "content-type": "application/json", accept: "application/json", "x-csrf-token": csrf },
    body: data === undefined ? undefined : JSON.stringify(data),
  }).then(async (r) => {
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || r.statusText);
    return d;
  });

  // --- selection with j and k ---------------------------------------------------------------
  let selected = null;
  const navItems = () => [...document.querySelectorAll("[data-nav]")];
  const select = (n) => {
    if (selected) selected.classList.remove("selected");
    selected = n;
    if (n) { n.classList.add("selected"); n.scrollIntoView({ block: "nearest" }); }
  };
  const step = (d) => {
    const items = navItems();
    if (items.length === 0) return;
    const i = selected ? items.indexOf(selected) : -1;
    select(items[Math.max(0, Math.min(items.length - 1, i + d))]);
  };

  // --- the board --------------------------------------------------------------------------
  const board = document.querySelector("[data-board]");
  const recount = () => {
    for (const col of document.querySelectorAll(".col")) {
      const n = col.querySelector("h2 .muted");
      if (n) n.textContent = String(col.querySelectorAll(".card").length);
    }
  };
  const moveCard = (card, col) => {
    const from = card.parentElement;
    const next = card.nextSibling;
    if (!col || col.contains(card)) return;
    col.querySelector("ol").prepend(card);
    recount();
    api("PATCH", "/issues/" + encodeURIComponent(card.dataset.key), { state: col.dataset.state }).catch((err) => {
      from.insertBefore(card, next);
      recount();
      alert("Could not move " + card.dataset.key + ": " + err.message);
    });
  };
  if (board) {
    board.addEventListener("dragstart", (e) => {
      const card = e.target.closest && e.target.closest(".card");
      if (!card) return;
      card.classList.add("dragging");
      e.dataTransfer.setData("text/plain", card.dataset.key);
      e.dataTransfer.effectAllowed = "move";
    });
    board.addEventListener("dragend", (e) => {
      const card = e.target.closest && e.target.closest(".card");
      if (card) card.classList.remove("dragging");
      for (const c of board.querySelectorAll(".over")) c.classList.remove("over");
    });
    board.addEventListener("dragover", (e) => {
      const col = e.target.closest(".col");
      if (!col) return;
      e.preventDefault();
      for (const c of board.querySelectorAll(".over")) if (c !== col) c.classList.remove("over");
      col.classList.add("over");
    });
    board.addEventListener("drop", (e) => {
      const col = e.target.closest(".col");
      if (!col) return;
      e.preventDefault();
      col.classList.remove("over");
      const key = e.dataTransfer.getData("text/plain");
      const card = [...board.querySelectorAll(".card")].find((c) => c.dataset.key === key);
      if (card) moveCard(card, col);
    });
  }
  const shiftCard = (d) => {
    if (!board || !selected || !selected.classList.contains("card")) return;
    const cols = [...board.querySelectorAll(".col")];
    const i = cols.indexOf(selected.closest(".col"));
    const target = cols[i + d];
    if (target) moveCard(selected, target);
  };

  // --- dialogs ----------------------------------------------------------------------------
  const help = () => {
    const d = el("dialog", "help");
    d.setAttribute("aria-label", "Keyboard shortcuts");
    d.append(el("h2", "", "Keyboard shortcuts"));
    const dl = el("dl");
    const keys = [
      ["Ctrl K or Cmd K", "Command palette: go anywhere, find any issue"],
      ["/", "Search"], ["c", "New issue"], ["j / k", "Next / previous issue"], ["Enter or o", "Open the selected issue"],
      ["[ / ]", "On a board: move the selected card to the previous / next column"],
      ["e", "Edit the issue"], ["m", "Write a comment"], ["s", "Change the status"],
      ["g then i", "My issues"], ["g then l / b / y", "This team's list / board / cycles"],
      ["g then p / v / a / s", "Projects / views / agents / settings"], ["?", "This help"], ["Esc", "Close"],
    ];
    for (const [k, v] of keys) { dl.append(el("dt", "", k)); dl.append(el("dd", "", v)); }
    d.append(dl);
    d.addEventListener("close", () => d.remove());
    body.append(d);
    d.showModal();
  };

  const commands = () => {
    const list = [
      ["My issues", root], ["New issue", root + "/new" + (team ? "?team=" + team : "")],
      ["Projects", root + "/projects"], ["Views", root + "/views"], ["Agents", root + "/agents"],
      ["Your account and API tokens", root + "/me"],
    ];
    if (body.dataset.admin) list.push(["Settings", root + "/settings"]);
    for (const a of document.querySelectorAll("header nav a[href*='/team/']")) {
      list.push([a.textContent + ": list", a.getAttribute("href")]);
      list.push([a.textContent + ": board", a.getAttribute("href") + "/board"]);
    }
    return list.map(([label, href]) => ({ label, href, hint: "Go" }));
  };

  const palette = () => {
    if (document.querySelector("dialog.palette")) return;
    const d = el("dialog", "palette");
    d.setAttribute("aria-label", "Command palette");
    const input = el("input");
    input.type = "search";
    input.placeholder = "Type a command, an issue key or words to search";
    input.setAttribute("aria-label", "Command or search");
    const ul = el("ul");
    ul.setAttribute("role", "listbox");
    d.append(input, ul);
    let items = [];
    let index = 0;
    let timer = 0;
    let seq = 0;
    const draw = () => {
      ul.replaceChildren();
      items.forEach((it, i) => {
        const li = el("li");
        li.setAttribute("role", "option");
        li.setAttribute("aria-selected", i === index ? "true" : "false");
        li.append(el("span", "", it.label), el("span", "hint", it.hint));
        li.addEventListener("click", () => go(it.href));
        ul.append(li);
      });
    };
    const update = () => {
      const q = input.value.trim().toLowerCase();
      const base = commands().filter((c) => c.label.toLowerCase().includes(q));
      items = base;
      index = 0;
      draw();
      clearTimeout(timer);
      if (q.length < 2) return;
      const mine = ++seq;
      timer = setTimeout(() => {
        api("GET", "/search?q=" + encodeURIComponent(input.value.trim()) + "&limit=8").then((d) => {
          if (mine !== seq) return;
          items = d.results.map((r) => ({ label: r.issue.key + "  " + r.issue.title, href: root + "/issue/" + r.issue.key, hint: r.issue.state.name })).concat(base);
          index = 0;
          draw();
        }).catch(() => {});
      }, 150);
    };
    input.addEventListener("input", update);
    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") { index = Math.min(items.length - 1, index + 1); draw(); e.preventDefault(); }
      else if (e.key === "ArrowUp") { index = Math.max(0, index - 1); draw(); e.preventDefault(); }
      else if (e.key === "Enter" && items[index]) { e.preventDefault(); go(items[index].href); }
    });
    d.addEventListener("close", () => d.remove());
    body.append(d);
    d.showModal();
    update();
    input.focus();
  };
  for (const b of document.querySelectorAll("[data-palette]")) b.addEventListener("click", palette);

  // --- keys -------------------------------------------------------------------------------
  let pending = "";
  const typing = (t) => t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); palette(); return; }
    if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || document.querySelector("dialog[open]")) return;
    const k = e.key;
    if (pending === "g") {
      pending = "";
      const t = team ? root + "/team/" + team : null;
      const to = { i: root, p: root + "/projects", v: root + "/views", a: root + "/agents", s: root + "/settings", l: t, b: t && t + "/board", y: t && t + "/cycles" }[k];
      if (to) { e.preventDefault(); go(to); }
      return;
    }
    const actions = {
      "?": help,
      "/": () => { const s = document.querySelector("[data-search]"); if (s) s.focus(); },
      g: () => { pending = "g"; setTimeout(() => { pending = ""; }, 1500); },
      c: () => go(root + "/new" + (team ? "?team=" + team : "")),
      j: () => step(1),
      k: () => step(-1),
      o: () => { if (selected && selected.dataset.href) go(selected.dataset.href); },
      Enter: () => { if (selected && selected.dataset.href) go(selected.dataset.href); },
      "[": () => shiftCard(-1),
      "]": () => shiftCard(1),
      e: () => { const d = document.querySelector("details[data-edit]"); if (d) { d.open = true; const f = d.querySelector("input:not([type=hidden]), textarea"); if (f) f.focus(); } },
      m: () => { const t = document.querySelector("textarea[data-comment]"); if (t) t.focus(); },
      s: () => { const s = document.querySelector('select[data-key="s"]'); if (s) s.focus(); },
    };
    const fn = actions[k];
    if (fn && (k !== "Enter" || selected)) { e.preventDefault(); fn(); }
  });
})();
`;
