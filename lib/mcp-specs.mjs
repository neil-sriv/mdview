/**
 * What `mdview mcp` knows about specs: their front matter, who owns them,
 * and whether one is approved. A spec is a Markdown file whose front matter
 * says `type: spec`.
 *
 * Approval is a rule, not a judgment: the spec's Approved line (a task-list
 * item that starts "Approved") has its box ticked, or a human's message that
 * reads exactly "approved" (ignoring case, surrounding spaces and one
 * trailing period or exclamation mark) is in a thread on that line.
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

const TICKED = /^\s*[-*+]\s+\[[xX]\]\s+(Approved(?![\w-]).*)$/;

/** The spec's Approved lines (task-list items outside code, quotes and front matter): block index, line, and the text of a ticked one. */
function approvedLines(text) {
  const lines = text.split(/\r?\n/);
  return parseBlocks(text)
    .filter((b) => b.kind === "paragraph" && APPROVED_LINE.test(lines[b.startLine - 1] ?? ""))
    .map((b) => ({ block: b.index, line: b.startLine, ticked: TICKED.exec(lines[b.startLine - 1])?.[1] ?? null }));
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
 *
 * A ticked Approved line approves, and ticking it can leave the approving
 * thread on an older version, so threads on older versions never count
 * against it. An unticked line needs "approved" in a thread on it now: a
 * scope change unticks the box, and that withdraws the earlier approval.
 */
export function approvalStatus(text, threads, { human } = {}) {
  const counts = (m) => m.authorKind === "human" && (!human || m.author === human);
  const lines = approvedLines(text);
  const blocks = lines.map((l) => l.block);
  const onLine = threads.filter((t) => onApprovedLine(t, blocks));
  const madeOnLine = threads.filter((t) => (t.source ?? "").split("\n").some((line) => APPROVED_LINE.test(line)));
  const approvalIn = (list) => {
    for (const t of list) {
      const m = t.messages.find((msg) => counts(msg) && isLiteralApproved(msg.body));
      if (m) return { thread: t.uid, by: m.author, at: m.sentAt };
    }
    return null;
  };
  const ticked = lines.find((l) => l.ticked);
  if (ticked) {
    const detail = `The Approved line's box is ticked (line ${ticked.line}: "${ticked.ticked}").`;
    return { status: "approved", reason: "ticked", detail, ...(approvalIn(onLine) ?? approvalIn(madeOnLine) ?? {}) };
  }
  const approval = approvalIn(onLine);
  if (approval) return { status: "approved", reason: "approved", ...approval };
  const elsewhere = threads.find((t) => !madeOnLine.includes(t) && t.messages.some((m) => counts(m) && isLiteralApproved(m.body)));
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
