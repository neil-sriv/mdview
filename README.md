# mdview

A local Markdown reader. Point it at a file or a folder, and it opens a browser tab with:

- GitHub-flavored rendering: tables, task lists, footnotes and syntax-highlighted code
- ` ```mermaid ` blocks drawn as diagrams, in the page's theme, with their source folded below each
- Notion-style toggle lists: a bullet that starts with `> ` folds away the rest of its item until you open it (example below)
- a file sidebar you can filter, and an "On this page" outline that follows your scroll
- relative links between documents that open in the viewer, with images served alongside
- live reload: save the file and the page updates without losing your place
- edit a spec in a plain text box, with the current text beside your draft when someone else saved first
- light and dark themes that follow the system, or pick one

## Setup

```bash
cd ~/mono/mdview
npm install
npm link   # optional: puts `mdview` on your PATH
```

Without `npm link`, run `node ~/mono/mdview/bin/mdview.mjs` in place of `mdview`.

## Use

```bash
mdview notes.md                    # opens notes.md; the sidebar lists its folder
mdview docs/                       # opens docs/README.md, index.md, or the first file
mdview --root docs docs/a/b.md     # serves all of docs/, starting at a/b.md
mdview --port 5000 --no-open       # first port to try, and no browser tab
```

The sidebar and links reach only files under the root. A link that climbs above it shows dotted, and clicking it says to restart with a wider `--root`.

## On a phone

Open mdview over HTTPS (a tailnet address works) and add it to the home screen. The page carries a web app manifest and a service worker, so it installs as its own app. On the computer, `http://127.0.0.1` is a secure context, and the worker registers there too.

While the app can reach the computer it saves the viewer and every Markdown file under the root, and refetches a file only when its contents change. Images those files reference are saved too, up to 2 MiB each (2,097,152 bytes); larger images stay online-only. Saved notes and the file list still open when the computer is unreachable, when a connection never answers, or when the proxy returns a gateway error. A silent connect is given up after three seconds. A banner shows when that copy was saved (`Offline — saved at 10:42`). Comment posting is off until the computer is back, and nothing is queued. Live reload waits quietly and reconnects on its own.

Under 820px wide, the topbar keeps the file-list button, the path, comments and a ⋯ menu; Edit, New, Copy Markdown and Theme live in that menu. Swipe right from the left edge (within 24px, 60px across) to open the file list, and swipe left on it or tap beside it to close it. In Safari and Chrome on iOS that edge swipe is the browser's Back whenever there is a page to go back to, so it opens the list reliably only in the home-screen app; the file-list button always works.

Paths are relative to the page, so this works through a proxy that rewrites the host. After installing this version, remove the old home-screen icon and add it again so the phone picks up the manifest.

| Key | Does |
|---|---|
| `/` | filter files (Enter opens the first match, Esc clears) |
| `\` | show or hide the file list |

## Editing a spec

On a spec (`project/name.md`, or `project/archive/name.md`), **Edit** opens the Markdown in a text box. **New** starts one. **Save** writes it with the version you opened. If the spec changed in the meantime, the page shows that text and your draft, side by side, or stacked on a narrow screen. You can copy your draft, reload the latest, or overwrite with your draft after reading both. The draft stays in the browser until a save succeeds. A key that already exists gets the same choice.

A toggle's first line is its title. Everything else in the item, including nested bullets and other toggles, shows once you open it:

```markdown
- > Why MySQL
  Vitess shards it, and the team already runs it.
  - a nested bullet, hidden too
```

On GitHub the same bullet reads as a quote with its text under it. A raw `<details>` block looks and behaves the same way. Toggles start closed, live reload keeps the ones you opened open, opening a comment hidden in one opens it, and printing opens them all.

The header shows word count, reading time and when the file last changed. Its buttons copy the file's Markdown, open it in Cursor, and switch the theme. The dot turns green while live reload is connected. Clicking the file path copies its absolute path.

## Comments for agents

Select text in a doc and click **Comment** (or press ⌘⇧M) to leave a note for an agent. Threads float in the margin beside their text, and the agent answers from a terminal:

```bash
mdview comments list notes.md                          # unresolved threads: whose turn, where they sit
mdview comments list docs/ --waiting-on agent --full   # everything waiting on the agent under a folder, in full
mdview comments show 12 15                             # threads in full, with the source of their blocks
mdview comments reply 12 -m "Which section should this move to?"
mdview comments suggest-resolve 12 -m "Moved it under Rollout."
mdview comments wait docs/                             # returns the moment anything there waits on the agent
```

Agents reply and suggest that a thread is resolved. Only you resolve or reopen one, in the viewer, or with `--human` in a terminal. **✓ Resolve** sits in every card's header, so a thread resolves in one click without opening it. A suggested thread turns green, and replying to it reopens it. A thread the agent answered shows **Your turn** with a blue edge.

**Waiting on you** sits at the top of the file list, with a count of every unresolved thread whose next word is yours: an agent answered it, or suggested resolving it. Each doc in the list shows its own count, and a closed folder sums the docs inside it. The link opens `/inbox`, which lists those threads by doc, each with its quote and the last thing said, and opens the thread in its doc when you click it. It lists what `mdview comments list <root> --waiting-on human` does, and both update as agents answer. It tracks whose turn a thread is, not what you have read.

In a comment or reply box, Enter starts a new line, and ⇧Enter or ⌘Enter submits. Clicking a card opens it in place, with its reply box focused, and scrolls its text level with it. The switch at the top of the margin flips between cards **Beside text** and a **List** of every thread, grouped by whose turn it is. Once a doc has had a comment, the margin stays when you resolve the last one, so the text does not move sideways.

While you write a comment, live reload waits, so the text never moves under it (the dot turns amber), and the comment anchors to the version you selected in even if an agent edited the file meanwhile.

To keep an agent from reacting to each comment in turn, batch them. The chevron beside **Comment** or **Reply** switches to **Add to batch**, which holds what you write as pending: you see it with a Pending chip and a gray edge, and agents see nothing. The choice sticks, across comments and visits, until you switch back. No key sends the batch: **Send** in the header publishes everything at once, so the agent wakes once.

`wait` returns within milliseconds of a comment while a viewer is open, because each viewer streams a doorbell event the moment the store changes and `wait` listens to it. With no viewer, `wait` checks the store itself every 100 ms. An agent should answer every thread waiting on it before it waits again, since anything left unanswered returns at once.

Only you can delete, and only in the viewer: **Delete thread** in a card's ⋯ menu removes the whole thread (picking it is the confirmation), and the × beside a reply removes that reply. Deleting is permanent. When a doc's last thread goes, mdview drops its stored versions too. [`skills/mdview-comments/SKILL.md`](skills/mdview-comments/SKILL.md) teaches an agent this loop. Copy it into your agent's skills folder.

mdview writes a file when you save a spec from the page. Other files stay as they are. Comments live in `~/.mdview/peanut.sqlite3` (set `MDVIEW_HOME` to move it), kept by [peanut](../peanut), the comment library mdview shares with diffview, and keyed by each file's real path. Once a doc has a comment, mdview keeps a copy of each version of it that it sees, and each comment remembers the version it was made on:

- A comment follows the doc into later versions while its paragraph, heading, list item, code block or table row keeps the same text. Reflowing a paragraph or renumbering a list does not change that.
- When the text changes, the comment is marked outdated and moves to the "On older versions" list. It shows what the text now reads and links to the version it was made on.

The version chip in the header (`v7`) lists every stored version. Renaming or moving a doc loses its comments.

## As an MCP server

`mdview mcp` serves the same loop to an MCP client, such as Cursor, over stdio. The client starts it as a child process, so nothing listens on a port:

```json
{ "mcpServers": { "mdview": { "command": "mdview", "args": ["mcp", "--root", "/path/to/specs"], "env": { "MDVIEW_AUTHOR": "spec-agent" } } } }
```

For a client that dials a server instead, such as Cursor's backend reaching this machine over a tailnet, `mdview mcp --http <addr>` serves MCP's Streamable HTTP transport at `http://<addr>/mcp` until it gets SIGINT or SIGTERM. `<addr>` is `host:port`, `[v6]:port`, `:port` or a port, and a bare port listens on `127.0.0.1`; pass the machine's tailnet address, such as `100.x.y.z:8787`, or keep `127.0.0.1` behind Tailscale Serve, to reach it from the tailnet only. It needs `--root`, and every request needs `Authorization: Bearer <token>`, compared in constant time, or it gets 401. The token comes from `MDVIEW_MCP_TOKEN`, or the variable `--token-env` names, and must be at least 16 characters; `--token` also takes it, but puts it in the process list. Each client session gets its own server on the shared store and `--sync`, and a session idle for 30 minutes is closed.

```sh
MDVIEW_MCP_TOKEN="$(openssl rand -hex 32)" mdview mcp --root /path/to/specs --http 100.x.y.z:8787
```

It serves each Markdown file under `--root` as `spec://<path>`, each unresolved thread as `thread://<uid>`, and the threads waiting on the agent as `threads://waiting`. Its tools are `list_threads`, `reply`, `suggest_resolve`, `add_thread` and `wait_for_threads` (at most 50 seconds). `show_spec` shows the spec and its threads as an inline MCP App, which Cursor draws in its chat, with a text summary for clients that can't. The tool names its App (`ui://mdview/show-spec`) in `_meta.ui.resourceUri`, and the App loads the spec's page with `tools/call` to `spec_page`, a read-only tool marked visible only to Apps (`_meta.ui.visibility: ["app"]`), so hosts such as Grok Bot that refuse an App's `resources/read` can draw it. On a host that passes no tool calls on, it reads the same page from `ui://mdview/spec/<path>`. Where the host passes tool calls on, the App has a Refresh button, Reply, Suggest resolve and Ask in chat (which prefills the chat with `ui/message`) on each thread, and Comment on selection, which starts a thread with `add_thread`. Its writes go out only from a click, are written as this agent like any other tool call, and it calls no other tool, so approving and resolving stay with the human. There is no tool to resolve, reopen or delete, a reply on a resolved thread is refused, and nothing outside the root is listed or read, including through a symlink. A message over 100 KB is refused, since MCP clients drop a stdio message over 10 MB. `list_specs` lists the specs (Markdown whose front matter says `type: spec`) with their owners and status; `--owner <id>` says which this agent owns. `approval_status` says whether a spec is approved: the box on the spec's Approved line (a task-list item starting `Approved`, outside code blocks and quotes) is ticked, or a human (named by `--human`) wrote exactly "approved", in any case and with an optional trailing `.` or `!`, in a thread on that line. Ticking the box, which can leave the approving thread on an older version of the spec, keeps the spec approved, and threads on older versions never count against it. Unticking the box withdraws the approval until a new "approved" on the line; a later message doesn't retract it. The store records a message's author as the command line or page that sent it, so `approval_status` is only as strict as who can run `mdview comments` as a human on that store. `--rules <file>` serves a process doc as `rules://spec-owner`, which the `answer_threads` and `start_spec` prompts point to. Prompt arguments and resource templates complete spec paths and thread uids. `--sync <command>` names a shell command that syncs this store copy and prints a JSON result. It adds a `sync` tool, which waits up to 5 seconds for the sync to end and fails when the result's `rejected` list is not empty. The server also starts a sync in the background when it lists threads, waits, checks approval or reads a thread, and after every write; no call waits for it, one sync runs at a time, and calls made during a sync start one more after it. When the last sync failed, the next result carries `syncError` with the reason the command printed, on stderr or as the `error` of its JSON on stdout. A command that exits 5 says another sync holds its lock, which the server takes as busy rather than failed and retries 10 seconds later. A sync that runs past 5 minutes is stopped. `commit_spec` commits a spec this agent owns, going by the owners in the committed spec: it stages only the spec's folder, leaving out specs in its subfolders, commits through the repository's hooks as `<author>: <message>`, pulls with rebase and pushes, after a confirmation listing the files that the client shows through elicitation. A client that can't show it, or that declines or cancels it, gets `needs confirmation` and no commit, unless the call passes `confirm` set to the spec's path, which only an approved spec takes. When the folder has nothing to commit because someone else, such as Obsidian Git's backup, already committed it, `commit_spec` writes nothing and returns `already committed` with that commit, its subject, and whether it is pushed. It refuses when anything outside the folder is staged, the branch has unpushed commits or no upstream, or a merge or rebase is under way. When the pull or push fails, the commit stays local and the error says so. Without `--root`, it uses the client's first workspace root. It exits once the client closes stdin or the process that started it goes away, even in the middle of a call. When the comment store can't be written, as when a sandboxed client lets a chat that isn't opened on a folder write only inside its workspace, the call that writes says so and names the store's folder. It always serves the local store: it warns when `MDVIEW_URL` is set, and `--local-only` refuses to start when `MDVIEW_URL` or a key variable is set.

The store keys each file by its absolute path on the machine that first commented on it. When the store is synced from a machine that keeps the specs somewhere else, pass `--store-root` with that machine's absolute path to the folder `--root` names, so its threads line up with this checkout and new threads land on the same docs. The server then reads each doc from this checkout's copy, never from the store-root path.

## Safety

mdview listens on 127.0.0.1 only, refuses requests that name any other host (which blocks DNS rebinding), and serves only files under the root. Comment writes must come from mdview's own page: they need its Origin and a JSON body, which other websites cannot send. Docs render with their raw HTML, but the page's Content-Security-Policy runs only mdview's own scripts, so a doc cannot act as you, and files opened from the root are sandboxed. Raw HTML can still load images from anywhere, so point mdview at files you trust.

## Development

```bash
npm test               # everything; the browser tests drive headless Chrome and skip without it
npm run test:browser   # just the browser tests
```

The viewer is ES modules under `public/js/`, which the browser loads as they are. `public/js/lib/` holds the parts that never touch the page, so the unit tests in `test/ui/` import them directly. The stylesheet is split into files under `public/styles/`, in the order `index.css` imports them, and the server inlines them into `/static/style.css` on every request: there is no build step, and a CSS edit shows on reload. Browser tests look for Chrome at its macOS path, or at `MDVIEW_CHROME`.

Changes under `public/` show on a page reload. Changes under `lib/` need running viewers restarted.
