/**
 * What `mdview mcp` knows about specs: their front matter, who owns them,
 * and whether one is approved. A spec is a Markdown file whose front matter
 * says `type: spec`.
 *
 * Approval is a rule, not a judgment: a human's message that reads exactly
 * "approved" (ignoring case, surrounding spaces and one trailing period or
 * exclamation mark), in a thread on the spec's Approved line, a task-list
 * item that starts "Approved".
 */
import { parseBlocks, splitFrontMatter } from "./render.mjs";

const APPROVED_LINE = /^\s*[-*+]\s+\[[ xX]\]\s+Approved(?![\w-])/;

function scalar(text) {
  const value = text.trim();
  const quoted = /^(["'])(.*)\1$/.exec(value);
  return quoted ? quoted[2] : value.replace(/\s+#.*$/, "");
}

/** `{a: b, c: "d"}` as an object; commas inside quotes stay in their value. */
function flowMap(text) {
  const map = {};
  for (const [, key, value] of text.slice(1, -1).matchAll(/\s*([\w-]+)\s*:\s*("[^"]*"|'[^']*'|[^,]*)\s*(?:,|$)/g)) if (key !== "__proto__") map[key] = scalar(value);
  return map;
}

/** `[a, "b, c"]` as a list of scalars. */
function flowList(text) {
  return [...text.slice(1, -1).matchAll(/\s*("[^"]*"|'[^']*'|[^,]+)\s*(?:,|$)/g)].map(([, value]) => scalar(value));
}

function value(text) {
  const raw = text.trim();
  if (raw.startsWith("{") && raw.endsWith("}")) return flowMap(raw);
  if (raw.startsWith("[") && raw.endsWith("]")) return flowList(raw);
  return scalar(raw);
}

/**
 * The front matter's top-level fields: scalars, flow lists, and block lists
 * of scalars or maps. Enough for a spec's title, status, type and owners;
 * anything else (block scalars, deeper nesting) is skipped.
 */
export function frontMatterFields(text) {
  const { frontMatter } = splitFrontMatter(text);
  const fields = {};
  let list = null;
  let map = null;
  for (const line of (frontMatter ?? "").split(/\r?\n/)) {
    const item = /^\s+-\s+(.*)$/.exec(line);
    if (item && list) {
      const pair = /^([\w-]+):\s+(.*)$/.exec(item[1]);
      map = pair && pair[1] !== "__proto__" ? { [pair[1]]: scalar(pair[2]) } : null;
      list.push(map ?? value(item[1]));
      continue;
    }
    const nested = /^\s+([\w-]+):\s+(.*)$/.exec(line);
    if (nested && map) {
      if (nested[1] !== "__proto__") map[nested[1]] = scalar(nested[2]);
      continue;
    }
    const field = /^([\w-]+):\s*(.*)$/.exec(line);
    list = map = null;
    if (!field || field[1] === "__proto__") continue;
    const raw = field[2].trim();
    if (raw === "") fields[field[1]] = list = [];
    else if (raw !== ">" && raw !== "|" && !/^[>|][-+]?$/.test(raw)) fields[field[1]] = value(raw);
  }
  return fields;
}

export function isSpec(fields) {
  return fields.type === "spec";
}

/** Whether `owner` is one of the spec's owners, named by id or as a plain string. */
export function ownsSpec(fields, owner) {
  if (!owner || !Array.isArray(fields.owners)) return false;
  return fields.owners.some((o) => (typeof o === "string" ? o : o.id) === owner);
}

export function isLiteralApproved(body) {
  return body.trim().replace(/[.!]$/, "").trim().toLowerCase() === "approved";
}

/** The block indexes of the spec's Approved lines: task-list items outside code, quotes and front matter. */
function approvedBlocks(text) {
  const lines = text.split(/\r?\n/);
  return parseBlocks(text)
    .filter((b) => b.kind === "paragraph" && APPROVED_LINE.test(lines[b.startLine - 1] ?? ""))
    .map((b) => b.index);
}

/**
 * Whether a thread is on one of the Approved lines now. It must also have
 * been made on an Approved line, so editing another block into one doesn't
 * carry that block's thread over. A thread outdated by ticking the box
 * still counts where its block now reads.
 */
function onApprovedLine(t, blocks) {
  const madeOnLine = (t.source ?? "").split("\n").some((line) => APPROVED_LINE.test(line));
  const now = t.blockIndex ?? t.nowReads?.blockIndex ?? null;
  return madeOnLine && blocks.includes(now);
}

/**
 * `approved` or `not_approved`, with the reason, from the spec's text and
 * every thread on it (resolved ones too). `human` names whose messages count;
 * without it, any human's do.
 */
export function approvalStatus(text, threads, { human } = {}) {
  const counts = (m) => m.authorKind === "human" && (!human || m.author === human);
  const blocks = approvedBlocks(text);
  const onLine = threads.filter((t) => onApprovedLine(t, blocks));
  for (const t of onLine) {
    const approval = t.messages.find((m) => counts(m) && isLiteralApproved(m.body));
    if (approval) return { status: "approved", reason: "approved", thread: t.uid, by: approval.author, at: approval.sentAt };
  }
  const elsewhere = threads.find((t) => !onLine.includes(t) && t.messages.some((m) => counts(m) && isLiteralApproved(m.body)));
  const whose = human ? human : "a human";
  const result = { status: "not_approved" };
  if (!blocks.length) Object.assign(result, { reason: "no_approved_line", detail: "The spec has no Approved line (a task-list item starting \"Approved\")." });
  else if (!onLine.length) Object.assign(result, { reason: "no_thread", detail: "No thread is on the Approved line." });
  else {
    const said = onLine.flatMap((t) => t.messages.filter(counts).map((m) => m.body));
    Object.assign(result, {
      reason: "not_literal",
      detail: said.length ? `No message from ${whose} on the Approved line reads exactly "approved".` : `Nothing from ${whose} is on the Approved line.`,
      said,
    });
  }
  if (elsewhere) {
    result.approvedElsewhere = elsewhere.uid;
    result.detail += ` "approved" was written in thread ${elsewhere.uid} instead, away from the Approved line; ask for it on the Approved line.`;
  }
  return result;
}
