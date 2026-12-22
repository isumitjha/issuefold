// The only stylesheet, served by this server: no third-party scripts, styles or fonts.

export const STYLE = `:root {
  color-scheme: light dark;
  --bg: #f7f6f2; --fg: #1d1b18; --muted: #6b665c; --line: #e2ddd2; --card: #fffefa; --soft: #efebe2;
  --accent: #b4441b; --accent-fg: #fff; --focus: #1d6fd1;
  --backlog: #8a847a; --unstarted: #5f5a52; --started: #b07d0c; --done: #2e7d4f; --canceled: #9b5149;
  --urgent: #c4231a; --high: #c45f1a; --medium: #8a6d1a; --low: #5f6b78;
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #141311; --fg: #ebe7df; --muted: #a29c90; --line: #2d2a25; --card: #1c1a17; --soft: #262420;
    --accent: #f08a5d; --accent-fg: #1a0e08; --focus: #7db4ff;
    --backlog: #8f897f; --unstarted: #bdb6a9; --started: #e6b450; --done: #6cc28f; --canceled: #d68c83;
    --urgent: #ff6b5e; --high: #f49a55; --medium: #d9bd64; --low: #9aa7b5;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); line-height: 1.5; font-size: 15px; }
a { color: var(--accent); }
:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.skip { position: absolute; left: -999px; }
.skip:focus { left: 1rem; top: .5rem; background: var(--card); padding: .3rem .6rem; z-index: 10; }
header.top { border-bottom: 1px solid var(--line); background: var(--card); position: sticky; top: 0; z-index: 5; }
header.top .bar { max-width: 80rem; margin: 0 auto; padding: .5rem 1rem; display: flex; flex-wrap: wrap; align-items: center; gap: .4rem 1rem; }
header.top .brand { font-weight: 750; color: var(--fg); text-decoration: none; letter-spacing: -.01em; }
header.top nav { display: flex; gap: .2rem .9rem; flex: 1; flex-wrap: wrap; }
header.top nav a { color: var(--muted); text-decoration: none; font-size: .92rem; }
header.top nav a[aria-current] { color: var(--fg); font-weight: 650; }
header.top .search input { width: 12rem; }
.who { display: flex; gap: .5rem; align-items: center; font-size: .9rem; }
main { max-width: 80rem; margin: 0 auto; padding: 1rem 1rem 3rem; }
footer { max-width: 80rem; margin: 0 auto; padding: 1rem; color: var(--muted); font-size: .8rem; }
h1 { font-size: 1.4rem; margin: .3rem 0 .5rem; overflow-wrap: anywhere; letter-spacing: -.01em; }
h2 { font-size: 1rem; margin: 1.5rem 0 .5rem; }
h3 { font-size: .92rem; margin: 1rem 0 .4rem; }
p { margin: .4rem 0; }
.muted { color: var(--muted); } .small { font-size: .84rem; }
.error { color: var(--urgent); font-weight: 600; }
code, kbd, .mono, .key { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .86em; }
kbd { border: 1px solid var(--line); border-bottom-width: 2px; border-radius: 4px; padding: 0 .3em; background: var(--soft); }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: .9rem 1rem; }
.narrow { max-width: 30rem; margin: 2rem auto; }
.grid { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr)); }
.stack { display: flex; flex-direction: column; gap: .6rem; align-items: stretch; }
.stack button { align-self: flex-start; }
.row-form, .filters { display: flex; flex-wrap: wrap; gap: .5rem .8rem; align-items: flex-end; margin: .6rem 0; }
form.inline { display: inline; }
label { display: flex; flex-direction: column; gap: .2rem; font-size: .84rem; color: var(--muted); }
label.check { flex-direction: row; align-items: center; gap: .4rem; color: var(--fg); }
fieldset { border: 1px solid var(--line); border-radius: 8px; display: flex; flex-wrap: wrap; gap: .3rem 1rem; }
input, select, textarea, button {
  font: inherit; color: var(--fg); background: var(--bg); border: 1px solid var(--line); border-radius: 7px; padding: .38rem .55rem;
}
textarea { width: 100%; resize: vertical; }
input[type="checkbox"] { width: auto; }
button, a.button { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); cursor: pointer; font-weight: 600; text-decoration: none; padding: .38rem .8rem; border-radius: 7px; display: inline-block; }
button.ghost, button.quiet, .quiet button { background: transparent; color: var(--muted); border-color: var(--line); font-weight: 500; }
button.danger, .danger { background: var(--urgent); border-color: var(--urgent); color: #fff; }
.inline button { padding: .1rem .5rem; font-size: .8rem; }
.head { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem 1.2rem; }
.tabs { display: flex; flex-wrap: wrap; gap: .3rem .9rem; align-items: center; }
.tabs a:not(.button) { color: var(--muted); text-decoration: none; padding: .15rem 0; border-bottom: 2px solid transparent; }
.tabs a[aria-current] { color: var(--fg); border-color: var(--accent); }
.empty { color: var(--muted); padding: .6rem 0; margin: 0; }
ul.rows { list-style: none; padding: 0; margin: .4rem 0; border: 1px solid var(--line); border-radius: 10px; background: var(--card); overflow: hidden; }
ul.rows > li.row { display: flex; flex-wrap: wrap; align-items: center; gap: .3rem .7rem; padding: .5rem .8rem; border-top: 1px solid var(--line); }
ul.rows > li:first-child { border-top: 0; }
ul.rows > li.group h2 { margin: 0; padding: .5rem .8rem; font-size: .82rem; background: var(--soft); border-top: 1px solid var(--line); }
ul.rows > li:first-child.group h2 { border-top: 0; }
li.row .title { color: var(--fg); text-decoration: none; font-weight: 550; flex: 1 1 14rem; min-width: 0; overflow-wrap: anywhere; }
li.row .key, .card .key, .lane .key { color: var(--muted); text-decoration: none; min-width: 4.5rem; }
[data-nav].selected { outline: 2px solid var(--focus); outline-offset: -2px; background: var(--soft); }
.tags { display: inline-flex; flex-wrap: wrap; gap: .3rem; align-items: center; }
.label { display: inline-flex; align-items: center; gap: .3rem; border: 1px solid var(--line); border-radius: 999px; padding: 0 .5rem; font-size: .76rem; color: var(--fg); }
.badge { display: inline-block; border-radius: 999px; padding: 0 .5rem; font-size: .74rem; background: var(--soft); color: var(--muted); white-space: nowrap; }
.badge.ready { background: transparent; border: 1px dashed var(--done); color: var(--done); }
.badge.claimed { background: transparent; border: 1px solid var(--started); color: var(--started); }
.badge.stale { background: transparent; border: 1px dashed var(--canceled); color: var(--canceled); }
.state { display: inline-block; border-radius: 999px; padding: 0 .55rem; font-size: .76rem; font-weight: 600; border: 1px solid currentColor; white-space: nowrap; }
.st-backlog { color: var(--backlog); } .st-unstarted { color: var(--unstarted); } .st-started { color: var(--started); }
.st-done { color: var(--done); } .st-canceled { color: var(--canceled); }
.prio { font-size: .74rem; font-weight: 650; min-width: 4.2rem; color: var(--muted); }
.p-urgent { color: var(--urgent); } .p-high { color: var(--high); } .p-medium { color: var(--medium); } .p-low { color: var(--low); }
.due { font-size: .8rem; color: var(--muted); }
.assignee { font-size: .82rem; color: var(--muted); min-width: 5rem; text-align: right; }
.board { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(15rem, 1fr); gap: .8rem; overflow-x: auto; padding-bottom: .5rem; align-items: start; }
.col { background: var(--soft); border-radius: 10px; padding: .5rem; min-height: 8rem; }
.col h2 { margin: .2rem .3rem .5rem; font-size: .85rem; }
.col.over { outline: 2px dashed var(--accent); }
.col ol { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: .45rem; min-height: 3rem; }
.board .card { padding: .55rem .65rem; cursor: grab; }
.board .card .title { display: block; color: var(--fg); text-decoration: none; font-weight: 550; margin: .15rem 0 .3rem; overflow-wrap: anywhere; }
.card-top { display: flex; justify-content: space-between; gap: .5rem; }
.card.dragging { opacity: .5; }
.lane-wrap h2 { margin-top: .6rem; }
ul.lane { list-style: none; padding: 0; margin: .3rem 0 1rem; display: grid; gap: .5rem; grid-template-columns: repeat(auto-fit, minmax(20rem, 1fr)); }
ul.lane > li { background: var(--card); border: 1px solid var(--line); border-left: 3px solid var(--started); border-radius: 8px; padding: .55rem .75rem; }
ul.lane ul { list-style: none; padding: 0; margin: .3rem 0 0; display: flex; flex-direction: column; gap: .35rem; }
ul.lane ul li { display: flex; flex-wrap: wrap; gap: .2rem .5rem; align-items: center; font-size: .88rem; }
.issue { display: grid; grid-template-columns: minmax(0, 1fr) 19rem; gap: 1.5rem; align-items: start; }
.props { position: sticky; top: 4rem; }
.props select[multiple] { min-height: 4rem; }
.actions { display: flex; flex-wrap: wrap; gap: .4rem; margin: .8rem 0; }
.prose { overflow-wrap: anywhere; }
.prose pre { background: var(--soft); padding: .6rem .8rem; border-radius: 8px; overflow-x: auto; }
.prose blockquote { border-left: 3px solid var(--line); margin: .4rem 0; padding-left: .8rem; color: var(--muted); }
.prose li.task { list-style: none; margin-left: -1.2rem; }
.acceptance { border: 1px dashed var(--done); border-radius: 10px; padding: .2rem 1rem .6rem; margin-top: 1rem; }
.crumbs { color: var(--muted); font-size: .88rem; }
ul.plain, ol.plain, ol.history, ol.comments, ul.cycles { list-style: none; padding: 0; margin: .3rem 0; display: flex; flex-direction: column; gap: .4rem; }
ol.history li { font-size: .86rem; }
ul.cycles .card { display: flex; flex-wrap: wrap; gap: .3rem .8rem; align-items: center; }
progress { width: 9rem; height: .6rem; accent-color: var(--done); }
dl.facts { display: grid; grid-template-columns: max-content 1fr; gap: .2rem .8rem; margin: .6rem 0; }
dt { color: var(--muted); } dd { margin: 0; overflow-wrap: anywhere; }
.table { overflow-x: auto; border: 1px solid var(--line); border-radius: 8px; background: var(--card); margin: .4rem 0; }
table { border-collapse: collapse; width: 100%; font-size: .88rem; }
th, td { text-align: left; padding: .45rem .7rem; border-bottom: 1px solid var(--line); vertical-align: middle; }
tbody tr:last-child td { border-bottom: 0; }
th { font-weight: 600; color: var(--muted); font-size: .78rem; }
details { margin: .6rem 0; } summary { cursor: pointer; color: var(--accent); }
.snippet { display: block; color: var(--muted); font-size: .86rem; }
.hit { flex: 1 1 16rem; min-width: 0; }
mark { background: color-mix(in srgb, var(--accent) 25%, transparent); color: inherit; border-radius: 3px; }
dialog { border: 1px solid var(--line); border-radius: 12px; background: var(--card); color: var(--fg); padding: 0; width: min(36rem, 94vw); }
dialog::backdrop { background: rgb(0 0 0 / .35); }
.palette input { width: 100%; border: 0; border-bottom: 1px solid var(--line); border-radius: 12px 12px 0 0; padding: .8rem 1rem; font-size: 1rem; background: transparent; }
.palette ul { list-style: none; margin: 0; padding: .3rem; max-height: 22rem; overflow-y: auto; }
.palette li { padding: .45rem .7rem; border-radius: 7px; cursor: pointer; display: flex; gap: .6rem; }
.palette li[aria-selected="true"] { background: var(--soft); }
.palette li .hint { color: var(--muted); margin-left: auto; font-size: .8rem; }
.help { padding: 1rem 1.2rem; }
.help dl { display: grid; grid-template-columns: max-content 1fr; gap: .3rem 1rem; }
@media (max-width: 52rem) {
  .issue { grid-template-columns: 1fr; }
  .props { position: static; }
  header.top .search input { width: 9rem; }
  .assignee { min-width: 0; }
  .board { grid-auto-columns: minmax(78vw, 1fr); }
}
`;
