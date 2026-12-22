/**
 * The spec App that `show_spec` returns inline: an MCP App resource (a
 * `ui://` resource with the mcp-app profile) that a client such as Cursor
 * draws in its chat, read-only. Hosts cap an inline App's size, so a long
 * spec, and then long threads, are cut to fit.
 */

import { parseBlocks, renderCommentBody, renderEmbedded, splitFrontMatter } from "./render.mjs";
import { STATUS_LABELS } from "./store.mjs";

export const APP_MIME = "text/html;profile=mcp-app";
export const MAX_APP_BYTES = 256 * 1024;
const APPROVED_LINE = /^\s*[-*+]\s+\[([ xX])\]\s+(Approved(?![\w-]).*)$/;
// Message lengths to try, longest first, when the threads alone don't fit.
const MESSAGE_LIMITS = [Infinity, 2000, 300, 0];

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ESCAPES[c]);
}

/** The spec's title: its front matter's title, else its first heading, else its path. */
function specTitle(relPath, text) {
  const { frontMatter, body } = splitFrontMatter(text);
  const title = frontMatter && /^title:\s*["']?(.+?)["']?\s*$/m.exec(frontMatter);
  if (title) return title[1];
  return /^#\s+(.+)$/m.exec(body)?.[1] ?? relPath;
}

const statusLabel = (t) => STATUS_LABELS[t.status] ?? t.status;

function threadLine(t) {
  const last = t.messages.at(-1);
  const turn = t.waitingOn ? `waiting on ${t.waitingOn}` : statusLabel(t);
  return `#${t.id} ${statusLabel(t)}, ${turn}${t.lines ? `, line ${t.lines[0]}` : ""}: ${last ? `${last.author}: ${last.body.split("\n")[0]}` : ""}`;
}

/** The plain-text summary for clients that can't draw the App. */
export function specSummary(relPath, text, threads) {
  const head = `${specTitle(relPath, text)} (${relPath}): ${threads.length} unresolved thread${threads.length === 1 ? "" : "s"}`;
  return [head, ...threads.map((t) => `- ${threadLine(t)}`)].join("\n");
}

function clip(body, limit) {
  const chars = Array.from(body);
  return chars.length <= limit ? body : `${chars.slice(0, limit).join("")}…`;
}

function threadHtml(t, limit, tag = "section") {
  const messages = t.messages
    .map((m) => `<li><b>${escapeHtml(m.author)}</b> <span class="kind">${escapeHtml(m.authorKind)}</span>${limit > 0 ? renderCommentBody(clip(m.body, limit)) : ""}</li>`)
    .join("");
  const where = t.state === "outdated" || !t.lines ? "outdated" : `line ${t.lines[0]}`;
  const turn = t.waitingOn ? ` · waiting on ${escapeHtml(t.waitingOn)}` : "";
  return `<${tag} class="thread ${escapeHtml(t.status)}${t.waitingOn === "agent" ? " agent" : ""}" data-uid="${escapeHtml(t.uid)}" data-id="${escapeHtml(t.id)}"><header>#${t.id} · ${escapeHtml(statusLabel(t))}${turn} · ${where}</header>${t.quote ? `<blockquote>${escapeHtml(t.quote)}</blockquote>` : ""}<ul>${messages}</ul></${tag}>`;
}

/** The first Approved line (a task-list item starting "Approved", outside code and quotes): its block, line and box. */
function approvedLine(text) {
  const lines = text.split(/\r?\n/);
  for (const block of parseBlocks(text)) {
    const match = block.kind === "paragraph" && APPROVED_LINE.exec(lines[block.startLine - 1] ?? "");
    if (match) return { block: block.index, line: block.startLine, ticked: match[1] !== " ", text: match[2] };
  }
  return null;
}

function banner(text, threads) {
  const approved = approvedLine(text);
  if (!approved) return `<div class="approval">No Approved line</div>`;
  const on = threads.filter((t) => t.blockIndex === approved.block).length;
  return `<div class="approval ${approved.ticked ? "ticked" : ""}">${approved.ticked ? "☑" : "☐"} ${escapeHtml(approved.text)} · line ${approved.line} · ${on} thread${on === 1 ? "" : "s"} on it</div>`;
}

/**
 * The page for the spec's first `keep` lines, with `threads` (cut to `shown`
 * of them) and each message cut to `limit` characters. The title, banner and
 * thread count always come from the whole spec.
 */
function appPage(relPath, text, threads, { keep, limit, shown = threads.length }) {
  const lines = text.split("\n");
  const visible = threads.slice(0, shown);
  const placed = new Set();
  const html = renderEmbedded(keep >= lines.length ? text : lines.slice(0, keep).join("\n"), relPath, (block) => {
    const here = visible.filter((t) => t.blockIndex === block);
    for (const t of here) placed.add(t);
    return here.map((t) => threadHtml(t, limit, "aside")).join("");
  });
  const rest = visible.filter((t) => !placed.has(t));
  const older = rest.filter((t) => t.blockIndex === null || t.blockIndex === undefined);
  const below = rest.filter((t) => !older.includes(t));
  const section = (title, list) => (list.length ? `<h2 class="older">${title}</h2>${list.map((t) => threadHtml(t, limit)).join("")}` : "");
  const notes = [keep < lines.length ? "the spec is cut to fit the chat" : "", limit < Infinity ? "long messages are shortened" : "", shown < threads.length ? `${threads.length - shown} more threads aren't shown` : ""];
  const note = notes.filter(Boolean).join("; ");
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'">
<title>${escapeHtml(specTitle(relPath, text))}</title><style>${STYLE}</style></head><body>
<div class="meta">${escapeHtml(relPath)} · ${threads.length} unresolved thread${threads.length === 1 ? "" : "s"}</div>${banner(text, threads)}
<article>${html}${note ? `<p class="cut">[${note}]</p>` : ""}</article>${section("Further down, past the cut", below)}${section("On older versions", older)}</body></html>`;
}

// Room in a tool result for its envelope and structuredContent, beside the page.
const RESULT_RESERVE = 4 * 1024;
// Measured as a JSON string, since that is how a tool result or resource carries the page.
const fits = (page) => Buffer.byteLength(JSON.stringify(page)) + RESULT_RESERVE < MAX_APP_BYTES;

/** The largest n in [0, max] for which `page(n)` fits, or -1. */
function largest(max, page) {
  if (!fits(page(0))) return -1;
  let lo = 0;
  let hi = max;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(page(mid))) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * The App's HTML: the spec rendered as mdview renders it, with its raw HTML
 * shown as text, each unresolved thread beside its block, and the Approved
 * line's state. No script runs, nothing loads, and no form submits. Under
 * the size cap it keeps as much of the spec as fits with every thread whole,
 * then shortens messages, then leaves out threads.
 */
export function specAppHtml(relPath, text, threads) {
  const total = text.split("\n").length;
  const whole = appPage(relPath, text, threads, { keep: total, limit: Infinity });
  if (fits(whole)) return whole;
  for (const limit of MESSAGE_LIMITS) {
    const keep = largest(total, (n) => appPage(relPath, text, threads, { keep: n, limit }));
    if (keep >= 0) return appPage(relPath, text, threads, { keep, limit });
  }
  const shown = Math.max(0, largest(threads.length, (n) => appPage(relPath, text, threads, { keep: 0, limit: 0, shown: n })));
  return appPage(relPath, text, threads, { keep: 0, limit: 0, shown });
}

/** The URI show_spec's `_meta.ui.resourceUri` names: one App for every spec. */
export const SHELL_URI = "ui://mdview/show-spec";

/** The URI of one spec's page, which the shell reads through the host. */
export const SPEC_PAGE_PREFIX = "ui://mdview/spec/";
export const specPageUri = (relPath) => `${SPEC_PAGE_PREFIX}${relPath.split("/").map(encodeURIComponent).join("/")}`;

/** The read-only, app-only tool that returns a spec's page. */
export const PAGE_TOOL = "spec_page";

/**
 * Every tool the App may call. None approves, resolves or commits: those
 * stay with the human, outside the App.
 */
export const APP_TOOLS = [PAGE_TOOL, "add_thread", "reply", "suggest_resolve"];

const SHELL_STYLE = `
.mdv-bar{position:sticky;top:0;z-index:1;display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:6px 0;background:inherit;font:12px system-ui}
.mdv-bar,.mdv-actions{background:#fff}.mdv-status{font:12px system-ui;color:#656d76}
.mdv-actions{display:flex;flex-wrap:wrap;gap:4px;margin-top:6px}
.mdv-actions button,.mdv-bar button,.mdv-composer button{font:12px system-ui;padding:2px 8px;border:1px solid #d0d7de;border-radius:6px;background:#f6f8fa;color:inherit;cursor:pointer}
.mdv-actions button:disabled,.mdv-bar button:disabled,.mdv-composer button:disabled{opacity:.5;cursor:default}
.mdv-composer{flex-basis:100%;margin-top:4px}.mdv-composer textarea{box-sizing:border-box;width:100%;font:12px system-ui;resize:vertical}
.mdv-composer blockquote{margin:2px 0;padding-left:6px;border-left:2px solid #d0d7de;color:#656d76;font-size:12px}
@media (prefers-color-scheme:dark){.mdv-bar,.mdv-actions{background:#0d1117}.mdv-actions button,.mdv-bar button,.mdv-composer button{background:#21262d;border-color:#30363d}.mdv-status{color:#9198a1}}`;

/**
 * The App the host draws for show_spec. Its URI is fixed in tools/list, so
 * it holds no spec: it joins the host, takes the tool's result and loads
 * that spec's page with tools/call to spec_page, or with resources/read on a
 * host that doesn't pass an App's tool calls on. Nodes from the page are
 * parsed, not run, so the page's own no-script rule still holds.
 *
 * Where the host passes tool calls on, each thread gets Reply, Suggest
 * resolve and Ask in chat, and a selection in the spec can start a thread.
 * Those writes go out only from a click, which is what a host such as Grok
 * Bot asks of a tool that isn't read-only.
 */
export const SHELL_HTML = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'">
<title>Spec</title><style>${SHELL_STYLE}</style></head><body><p id="status" class="mdv-status">Loading the spec…</p>
<script>(() => {
  const TOOLS = ${JSON.stringify(APP_TOOLS)};
  let next = 1;
  const pending = new Map();
  const send = (msg) => window.parent.postMessage({ jsonrpc: "2.0", ...msg }, "*");
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = next++;
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });
  // Sends synchronously, so a call made in a click handler goes out while the click still counts.
  async function callTool(name, args) {
    if (!TOOLS.includes(name)) throw new Error(name + " is not a tool this App calls");
    const res = await request("tools/call", { name, arguments: args });
    if (res?.isError) throw new Error((res.content ?? []).map((c) => c.text).join(" ") || name + " failed");
    return res;
  }
  const status = (text) => { const el = document.getElementById("status"); if (el) el.textContent = text; };
  const resize = () => send({ method: "ui/notifications/size-changed", params: { height: document.documentElement.scrollHeight } });
  const el = (tag, props, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
  const button = (label, onClick) => { const b = el("button", { type: "button", textContent: label }); b.addEventListener("click", onClick); return b; };

  let spec = null;
  let hostTools = true;
  let loading = false;

  async function fetchPage() {
    const errors = [];
    if (hostTools) {
      try {
        const res = await callTool("${PAGE_TOOL}", spec.path ? { path: spec.path } : { uri: spec.uri });
        return res.content?.find((c) => c.type === "text")?.text ?? "";
      } catch (error) {
        errors.push(error.message);
      }
    }
    try {
      const res = await request("resources/read", { uri: spec.uri });
      return res.contents?.[0]?.text ?? "";
    } catch (error) {
      errors.push(error.message);
    }
    throw new Error(errors.join("; "));
  }

  async function load(done) {
    if (loading) return;
    loading = true;
    status("Loading the spec…");
    try {
      render(await fetchPage());
      if (done) status(done);
    } catch (error) {
      status("Couldn't read the spec: " + (error?.message ?? error));
    } finally {
      loading = false;
    }
  }

  function composer(label, quote, onSend) {
    const text = el("textarea", { rows: 3, placeholder: "Message, in Markdown" });
    const note = el("span", { className: "mdv-status" });
    const box = el("div", { className: "mdv-composer" });
    const sendButton = button(label, () => {
      const message = text.value.trim();
      if (!message) return void (note.textContent = "Write a message first.");
      sendButton.disabled = true;
      note.textContent = "Sending…";
      onSend(message).then(
        () => load("Sent."),
        (error) => {
          sendButton.disabled = false;
          note.textContent = "Couldn't send: " + error.message;
        },
      );
    });
    if (quote) box.append(el("blockquote", { textContent: quote }));
    box.append(text, el("div", { className: "mdv-actions" }, sendButton, button("Cancel", () => box.remove()), note));
    return box;
  }

  function threadActions(thread) {
    const { uid, id } = thread.dataset;
    const bar = el("div", { className: "mdv-actions" });
    const open = (label, tool) => {
      bar.querySelector(".mdv-composer")?.remove();
      bar.append(composer(label, "", (message) => callTool(tool, { thread: uid, message })));
      bar.querySelector("textarea").focus();
    };
    bar.append(
      button("Reply", () => open("Send reply", "reply")),
      button("Suggest resolve", () => open("Suggest resolving", "suggest_resolve")),
      button("Ask in chat", () =>
        request("ui/message", { role: "user", content: [{ type: "text", text: "Address thread #" + id + " (" + uid + ") on " + spec.path + "." }] })
          .then(() => status("Asked in the chat about #" + id + "."), (error) => status("Couldn't ask in the chat: " + error.message)),
      ),
    );
    return bar;
  }

  let quote = "";
  function toolbar() {
    const bar = el("div", { className: "mdv-bar" }, button("Refresh", () => load()));
    if (hostTools) {
      const comment = button("Comment on selection", () => {
        const picked = quote;
        document.querySelector(".mdv-bar .mdv-composer")?.remove();
        bar.append(composer("Start thread", picked, (message) => callTool("add_thread", { path: spec.path, quote: picked, message })));
      });
      comment.disabled = !quote;
      comment.id = "comment";
      bar.append(comment);
    }
    bar.append(el("span", { id: "status", className: "mdv-status" }));
    return bar;
  }
  document.addEventListener("selectionchange", () => {
    const sel = document.getSelection();
    const text = sel && !sel.isCollapsed && document.querySelector("article")?.contains(sel.anchorNode) ? sel.toString().trim() : "";
    if (!text) return;
    quote = text;
    const comment = document.getElementById("comment");
    if (comment) comment.disabled = false;
  });

  function render(html) {
    const page = new DOMParser().parseFromString(html, "text/html");
    for (const old of document.querySelectorAll("style[data-page]")) old.remove();
    for (const style of page.querySelectorAll("style")) {
      const copy = document.importNode(style, true);
      copy.dataset.page = "";
      document.head.append(copy);
    }
    quote = "";
    document.body.replaceChildren(toolbar(), ...[...page.body.childNodes].map((n) => document.importNode(n, true)));
    if (hostTools && spec.path) for (const thread of document.querySelectorAll(".thread[data-uid]")) thread.append(threadActions(thread));
    resize();
  }

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg || msg.jsonrpc !== "2.0") return;
    if ("id" in msg && !("method" in msg)) {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
      return;
    }
    if (msg.method === "ui/notifications/tool-result") {
      const result = msg.params?.structuredContent;
      if (!result?.uri || (spec?.uri === result.uri && document.querySelector(".mdv-bar"))) return;
      spec = { path: result.path, uri: result.uri };
      load();
    }
  });
  new ResizeObserver(resize).observe(document.documentElement);
  request("ui/initialize", { protocolVersion: "2026-01-26", appInfo: { name: "mdview show_spec", version: "1" }, appCapabilities: {} })
    .then((init) => {
      const caps = init?.hostCapabilities;
      hostTools = !caps || "serverTools" in caps;
      send({ method: "ui/notifications/initialized", params: {} });
    })
    .catch((error) => status("The host refused the App: " + error.message));
})();</script></body></html>`;

const STYLE = `
body{font:14px/1.55 -apple-system,system-ui,sans-serif;margin:0;padding:12px 300px 12px 16px;color:#1f2328;background:#fff}
@media (max-width:640px){body{padding-right:16px}aside.thread{float:none;margin:8px 0;width:auto}}
.meta{color:#656d76;font-size:12px}.approval{margin:6px 0 10px;padding:4px 8px;border-radius:6px;background:#fff8c5;font-size:13px}
.approval.ticked{background:#dafbe1}h1,h2{border-bottom:1px solid #d0d7de;padding-bottom:4px}
pre{padding:8px;overflow:auto;background:#f6f8fa;border-radius:6px}code{font:12px ui-monospace,monospace}
table{border-collapse:collapse}td,th{border:1px solid #d0d7de;padding:4px 8px}
.thread{border:1px solid #d0d7de;border-radius:6px;padding:6px 8px;margin-bottom:8px;font-size:12px;background:#fff}
aside.thread{float:right;clear:right;width:260px;margin-right:-284px}
.thread.agent{border-left:3px solid #0969da}.thread.suggested{border-left:3px solid #1a7f37}
.thread header{color:#656d76}.thread blockquote{margin:4px 0;padding-left:8px;border-left:2px solid #d0d7de;color:#656d76}
.thread ul{list-style:none;padding:0;margin:0}.thread li{margin-top:4px}.thread li p{margin:2px 0}.kind{font-size:11px;color:#656d76}
.older{font-size:14px}.cut{color:#656d76}
@media (prefers-color-scheme:dark){body{color:#e6edf3;background:#0d1117}.thread{border-color:#30363d;background:#161b22}pre,code{background:#161b22}
.approval{background:#3b2e00}.approval.ticked{background:#0f3d1e}.meta,.cut,.kind,.thread header,.thread blockquote{color:#9198a1}}`;
