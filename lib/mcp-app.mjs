/**
 * The spec App that `show_spec` returns inline: an MCP App resource (a
 * `ui://` resource with the mcp-app profile) that a client such as Cursor
 * draws in its chat, read-only. Hosts cap an inline App's size, so a long
 * spec is cut to fit.
 */

export const APP_MIME = "text/html;profile=mcp-app";
export const MAX_APP_BYTES = 256 * 1024;
// Room for the page around the spec and its threads.
// The page around the spec and threads, with room to spare.
const CHROME_BYTES = 8 * 1024;
const THREAD_BUDGET = 64 * 1024;

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ESCAPES[c]);
}

/** The spec's title: its front matter's title, else its first heading, else its path. */
export function specTitle(relPath, text) {
  const front = /^---\n([\s\S]*?)\n---/.exec(text);
  const title = front && /^title:\s*["']?(.+?)["']?\s*$/m.exec(front[1]);
  if (title) return title[1];
  return /^#\s+(.+)$/m.exec(text)?.[1] ?? relPath;
}

function threadLine(t) {
  const last = t.messages.at(-1);
  const turn = t.waitingOn ? `waiting on ${t.waitingOn}` : t.status;
  return `#${t.id} ${t.status}, ${turn}${t.lines ? `, line ${t.lines[0]}` : ""}: ${last ? `${last.author}: ${last.body.split("\n")[0]}` : ""}`;
}

/** The plain-text summary for clients that can't draw the App. */
export function specSummary(relPath, text, threads) {
  const head = `${specTitle(relPath, text)} (${relPath}): ${threads.length} unresolved thread${threads.length === 1 ? "" : "s"}`;
  return [head, ...threads.map((t) => `- ${threadLine(t)}`)].join("\n");
}

function threadHtml(t) {
  const messages = t.messages
    .map((m) => `<li><b>${escapeHtml(m.author)}</b> <span class="kind">${escapeHtml(m.authorKind)}</span><div>${escapeHtml(m.body)}</div></li>`)
    .join("");
  const where = t.lines ? `line ${t.lines[0]}` : "outdated";
  return `<section class="thread ${t.waitingOn === "agent" ? "agent" : ""}"><header>#${t.id} · ${escapeHtml(t.status)}${t.waitingOn ? ` · waiting on ${escapeHtml(t.waitingOn)}` : ""} · ${where}</header>${t.quote ? `<blockquote>${escapeHtml(t.quote)}</blockquote>` : ""}<ul>${messages}</ul></section>`;
}

/** The App's HTML: the spec's text beside its unresolved threads. */
/** `text` escaped, cut at a character so the result takes at most `budget` bytes. */
function fitEscaped(text, budget) {
  let end = text.length;
  let html = escapeHtml(text);
  while (Buffer.byteLength(html) > budget) {
    end = Math.floor((end * budget) / Buffer.byteLength(html) * 0.98);
    if (/[\uD800-\uDBFF]/.test(text[end - 1] ?? "")) end--;
    html = escapeHtml(text.slice(0, end));
  }
  return html;
}

export function specAppHtml(relPath, text, threads) {
  const cards = [];
  let used = 0;
  for (const t of threads) {
    const card = threadHtml(t);
    if (used + Buffer.byteLength(card) > THREAD_BUDGET) break;
    cards.push(card);
    used += Buffer.byteLength(card);
  }
  if (cards.length < threads.length) cards.push(`<p>${threads.length - cards.length} more threads aren't shown.</p>`);
  const title = escapeHtml(specTitle(relPath, text));
  const spec = fitEscaped(text, MAX_APP_BYTES - CHROME_BYTES - used - Buffer.byteLength(title + escapeHtml(relPath)) * 2);
  const cut = spec.length < escapeHtml(text).length;
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>
body{font:14px/1.5 -apple-system,system-ui,sans-serif;margin:0;padding:12px;color:#1f2328;background:#fff}
@media (prefers-color-scheme:dark){body{color:#e6edf3;background:#0d1117}.thread{border-color:#30363d}}
h1{font-size:16px;margin:0 0 4px}.path{color:#656d76;font-size:12px;margin-bottom:10px}
.cols{display:grid;grid-template-columns:minmax(0,3fr) minmax(0,2fr);gap:12px}
pre{white-space:pre-wrap;font:12px/1.45 ui-monospace,monospace;margin:0;max-height:480px;overflow:auto}
.thread{border:1px solid #d0d7de;border-radius:6px;padding:8px;margin-bottom:8px}.thread.agent{border-left:3px solid #0969da}
.thread header{font-size:12px;color:#656d76}blockquote{margin:4px 0;padding-left:8px;border-left:2px solid #d0d7de;color:#656d76}
ul{list-style:none;padding:0;margin:0}li{margin-top:4px}li div{white-space:pre-wrap}.kind{font-size:11px;color:#656d76}
</style></head><body><h1>${title}</h1><div class="path">${escapeHtml(relPath)} · ${threads.length} unresolved thread${threads.length === 1 ? "" : "s"}</div>
<div class="cols"><pre>${spec}${cut ? "\n\n[cut to fit the chat]" : ""}</pre><div>${cards.join("") || "<p>No unresolved threads.</p>"}</div></div></body></html>`;
  return html;
}
