/**
 * `mdview mcp`: the comment loop as an MCP server over stdio. The client
 * starts it as a child process and it exits with its parent, so nothing
 * listens on a port and no key is involved.
 *
 * It opens the same peanut store as `mdview comments`, through the same code,
 * so the store's rules hold: the server acts as an agent, and no tool can
 * resolve, reopen or delete a thread, or write a human message. Every doc
 * and thread it lists or reads sits under one root folder.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { completable } from "@modelcontextprotocol/sdk/server/completable.js";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { isMarkdown, listMarkdown, MAX_FILES, resolveInRoot, toPosix } from "./files.mjs";
import { APP_MIME, PAGE_TOOL, SHELL_HTML, SHELL_URI, SPEC_PAGE_PREFIX, specAppHtml, specPageUri, specSummary } from "./mcp-app.mjs";
import { backgroundSync, commitFolder, committedText } from "./mcp-git.mjs";
import { parseAddress, serveHttp } from "./mcp-http.mjs";
import { approvalStatus, frontMatterFields, isSpec, ownsSpec } from "./mcp-specs.mjs";
import { readOrNull } from "./peanut-app.mjs";
import { splitFrontMatter } from "./render.mjs";
import { docKey, isWaitingOn, openStore, StoreError, storeHome } from "./store.mjs";

// Long enough that guessing it over the network is hopeless.
const MIN_TOKEN = 16;

const USAGE = `Usage: mdview mcp [options]

Serves Markdown specs and their comment threads to an MCP client over stdio,
or with --http over Streamable HTTP. It reads only flags and the
environment.

Options:
  --root <dir>    The folder of specs the server may see (default: the client's
                  first workspace root, or the current folder)
  --store-root <dir>
                  Where --root's docs sit in the store's keys, for a store
                  synced from a machine that keeps them elsewhere (default:
                  --root itself)
  --owner <id>    Who this agent is, matched against a spec's owners (by id)
  --human <name>  The name the human's messages carry, for approval_status
  --rules <file>  A Markdown file served as rules://spec-owner
  --sync <cmd>    The shell command that syncs this store copy and prints JSON;
                  adds the sync tool, and starts a background sync around
                  reads and writes. Exit status 5 means another sync holds
                  the lock, and the server tries again later
  --local-only    Refuse to start if MDVIEW_URL or a key variable is set
  --http <addr>   Serve Streamable HTTP at http://<addr>/mcp instead of stdio,
                  until SIGINT or SIGTERM. <addr> is host:port, :port or a
                  port (host 127.0.0.1). Needs --root and a bearer token
  --token-env <var>
                  The variable holding the bearer token for --http (default:
                  MDVIEW_MCP_TOKEN)
  --token <token> The bearer token itself; prefer --token-env, which keeps it
                  out of the process list
  -h, --help      Show this help

Environment:
  MDVIEW_HOME     The store's folder (default: ~/.mdview)
  MDVIEW_AUTHOR   The agent's name on its messages (default: agent)
  MDVIEW_SESSION  The agent's session on its messages (default:
                  CURSOR_CONVERSATION_ID)
  MDVIEW_MCP_TOKEN
                  The bearer token --http requires, at least ${MIN_TOKEN} characters
`;

const VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

/** What --local-only refuses: a remote store, or any key mdview or Cursor would send. */
export const LOCAL_ONLY_REFUSES = [
  "MDVIEW_URL",
  "MDVIEW_AGENT_KEY",
  "MDVIEW_ADMIN_KEY",
  "MDVIEW_BACKUP_KEY",
  "MDVIEW_ACCESS_CLIENT_ID",
  "MDVIEW_ACCESS_CLIENT_SECRET",
  "MDVIEW_ADMIN_ACCESS_CLIENT_ID",
  "MDVIEW_ADMIN_ACCESS_CLIENT_SECRET",
  "CURSOR_API_KEY",
];

// Under a client's tool timeout, which is often 60 seconds.
export const MAX_WAIT_SECONDS = 50;
const POLL_MS = 100;
// How often wait_for_threads starts a sync while it waits, so a remote comment can arrive.
const SYNC_DURING_WAIT_MS = 15_000;
// How often the server checks that the process that started it is still there.
const PARENT_CHECK_MS = 2_000;
// The longest the sync tool waits for a run to end before it answers that the run goes on.
const SYNC_TOOL_WAIT_MS = 5_000;
const LIST_CHANGE_MS = 2000;

// Large messages are refused: the SDK drops a stdio message over 10 MB, and a reply repeats the thread.
const MAX_MESSAGE = 100_000;
const READ_ONLY = { readOnlyHint: true, openWorldHint: false };
const WRITES_STORE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const WRITES_OUTSIDE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

/** A refusal; the SDK hands its message to the agent as the tool's error. */
class ToolError extends Error {}

/** The parts of a thread an agent acts on, with its doc as a root-relative path. */
function threadJson(rel, result, { full = true } = {}) {
  const t = result.thread;
  const pick = (m) => (full ? { uid: m.uid, id: m.id, versionSeq: m.versionSeq } : {});
  const brief = {
    uid: t.uid,
    id: t.id,
    path: rel(result.doc),
    status: t.status,
    waitingOn: t.waitingOn,
    state: t.state,
    lines: t.lines,
    blockIndex: t.blockIndex,
    heading: t.heading,
    quote: t.quote,
    messages: t.messages.map((m) => ({ ...pick(m), author: m.author, authorKind: m.authorKind, body: m.body, sentAt: m.sentAt })),
  };
  if (!full) return brief;
  return { ...brief, version: result.version.seq, latestVersion: result.version.latestSeq, source: t.source, madeOn: t.madeOn, nowReads: t.nowReads };
}

function jsonResult(value) {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
}

/** A root-relative path as a spec:// URI, and back. */
const specUri = (relPath) => `spec://${relPath.split("/").map(encodeURIComponent).join("/")}`;
function specPath(raw) {
  try {
    return String(raw).split("/").map(decodeURIComponent).join("/");
  } catch {
    throw new ToolError(`Not a spec path: ${raw}`);
  }
}

/** Sends a request's progress notifications, when its client asked for them. */
function progressFor(extra) {
  const token = extra?._meta?.progressToken;
  let step = 0;
  return (message) => {
    if (token === undefined) return;
    extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: ++step, message } }).catch(() => {});
  };
}

/**
 * The server, with the store and root it acts on. `root` may be a promise,
 * for a root that comes from the client's roots after it initializes.
 *
 * Docs are keyed by their absolute path on the machine that first commented
 * on them. `storeRoot` names where the root's docs sit in those keys, so a
 * store synced from another machine lines up with this checkout; it
 * defaults to the root itself.
 */
export function createServer({ store, root, author, storeRoot, owner, human, rules, sync, syncer: sharedSyncer }) {
  let rootDir;
  let keyRoot;
  const ready = Promise.resolve(root).then((dir) => {
    rootDir = fs.realpathSync(dir);
    keyRoot = storeRoot ?? rootDir;
    store.readDoc = (key) => (inRoot(key) ? readLocal(key) : null);
  });

  const under = (dir, file) => {
    const r = path.relative(dir, file);
    return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
  };
  const inRoot = (key) => under(keyRoot, key);
  const rel = (key) => toPosix(path.relative(keyRoot, key));
  /** The store key of a file in this checkout's root. */
  const keyOf = (abs) => path.join(keyRoot, path.relative(rootDir, docKey(abs)));
  /** This checkout's copy of the doc a store key names, unless a symlink takes it out of the root. */
  function readLocal(key) {
    const local = path.join(rootDir, path.relative(keyRoot, key));
    return under(rootDir, docKey(local)) ? readOrNull(local) : null;
  }
  const stat = (abs) => {
    try {
      return fs.statSync(abs, { throwIfNoEntry: false });
    } catch {
      return undefined;
    }
  };
  const readSpec = (abs) => (isMarkdown(abs) && stat(abs)?.isFile() ? fs.readFileSync(abs, "utf8") : null);
  /** Markdown under the root, leaving out symlinks that lead outside it. */
  const specFiles = async () => (await listMarkdown(rootDir)).filter((file) => under(rootDir, docKey(path.join(rootDir, file))));

  /** A root-relative path as an absolute one under the root, or a refusal. */
  function underRoot(relPath) {
    const abs = resolveInRoot(rootDir, relPath ?? "");
    if (!abs || !under(rootDir, docKey(abs))) throw new ToolError(`${relPath} is outside the root`);
    return abs;
  }

  /** A path argument as a store key, and whether it names a folder. */
  function target(relPath) {
    const abs = underRoot(relPath);
    const found = stat(abs);
    if (!found && !store.findDoc(keyOf(abs))) throw new ToolError(`No such file or folder: ${relPath}`);
    return { key: keyOf(abs), folder: Boolean(found?.isDirectory()) };
  }

  /** A thread by uid or id, refused unless its doc is under the root. */
  function threadOf(ref) {
    let key;
    try {
      key = store.docOf(ref);
    } catch (error) {
      if (error instanceof StoreError) throw new ToolError(`No thread ${ref} under the root`);
      throw error;
    }
    if (!inRoot(key)) throw new ToolError(`No thread ${ref} under the root`);
    store.observe(key);
    return store.thread(ref);
  }

  /** Doc keys with threads under each path: a folder covers every doc inside it. */
  function docsAt(paths) {
    const keys = new Set();
    for (const { key, folder } of paths.map(target)) {
      if (folder) for (const doc of store.docsUnder(key)) keys.add(doc);
      else keys.add(key);
    }
    return [...keys].filter(inRoot);
  }

  function listThreads({ paths = ["."], waiting_on: waitingOn, full = false, all = false }) {
    const docs = [];
    for (const key of docsAt(paths)) {
      store.observe(key);
      const result = store.threadsAt(key);
      if (!result) continue;
      const threads = result.threads.filter((t) => (all || t.status !== "resolved") && (!waitingOn || isWaitingOn(t, waitingOn)));
      if (!threads.length) continue;
      docs.push({
        path: rel(key),
        version: result.version.seq,
        threads: threads.map((thread) => threadJson(rel, { doc: key, version: result.version, thread }, { full })),
      });
    }
    return { docs };
  }

  /** Runs `step` after the previous one on the same queue has finished. */
  const queue = () => {
    let last = Promise.resolve();
    return (step) => {
      const run = last.then(step);
      last = run.catch(() => {});
      return run;
    };
  };
  const commitQueue = queue();
  // With --sync, the tools that read also sync, so they write the transport too.
  const reads = sync ? { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } : READ_ONLY;
  const syncer = sync ? (sharedSyncer ?? backgroundSync(sync)) : null;

  /**
   * Starts a sync in the background around a read or write when configured;
   * the call never waits for it. `syncError` says the last sync failed, so a
   * change stored here may not have reached the other copies yet.
   */
  function autoSync() {
    if (!syncer) return {};
    const { last } = syncer.status();
    syncer.start();
    return last && !last.ok && !last.busy ? { syncError: last.error } : {};
  }

  /**
   * Every spec under the root: Markdown whose front matter says type: spec.
   * A symlink that leads out of the root is skipped. `truncated` says the
   * walk stopped at its file limit.
   */
  async function specs() {
    const files = await listMarkdown(rootDir);
    const found = [];
    for (const relPath of files) {
      const abs = path.join(rootDir, relPath);
      if (!under(rootDir, docKey(abs))) continue;
      const text = fs.readFileSync(abs, "utf8");
      const fields = frontMatterFields(text);
      if (isSpec(fields)) found.push({ path: relPath, text, fields });
    }
    return { specs: found, truncated: files.length >= MAX_FILES };
  }

  function specText(relPath) {
    const file = underRoot(relPath);
    const text = readSpec(file);
    if (text === null || !isSpec(frontMatterFields(text))) throw new ToolError(`No spec ${relPath} under the root`);
    return { file, text };
  }

  /** Root-relative spec paths that start with what the client has typed so far. */
  async function completeSpecPath(value = "") {
    await ready;
    return (await specs()).specs.map((s) => s.path).filter((p) => p.startsWith(value));
  }

  function waitingScope(paths) {
    const scope = { files: [], folders: [] };
    for (const { key, folder } of paths.map(target)) (folder ? scope.folders : scope.files).push(key);
    return scope;
  }

  /** The unresolved threads under the root, read without observing any doc. */
  const threadUids = () =>
    store
      .docsUnder(keyRoot)
      .filter(inRoot)
      .flatMap((key) => store.threadsAt(key)?.threads.filter((t) => t.status !== "resolved").map((t) => t.uid) ?? []);

  const server = new McpServer(
    { name: "mdview", version: VERSION },
    {
      instructions:
        "Specs are Markdown files under one root, and people comment on them in mdview. Read threads://waiting for the threads waiting on you, " +
        "answer each with reply, or suggest_resolve once the spec says what was asked. Only a human resolves a thread.",
    },
  );

  server.registerResource(
    "spec",
    new ResourceTemplate("spec://{+path}", {
      complete: { path: completeSpecPath },
      list: async () => {
        await ready;
        return { resources: (await specFiles()).map((file) => ({ uri: specUri(file), name: file, mimeType: "text/markdown" })) };
      },
    }),
    { title: "Spec", description: "A Markdown spec under the root, front matter included", mimeType: "text/markdown" },
    async (uri, { path: raw }) => {
      await ready;
      const relPath = specPath(raw);
      const text = readSpec(underRoot(relPath));
      if (text === null) throw new ToolError(`No spec ${relPath} under the root`);
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text }] };
    },
  );

  server.registerResource(
    "thread",
    new ResourceTemplate("thread://{uid}", {
      complete: {
        uid: async (value = "") => {
          await ready;
          return listThreads({}).docs.flatMap((d) => d.threads.map((t) => t.uid)).filter((uid) => uid.startsWith(value));
        },
      },
      list: async () => {
        await ready;
        const { docs } = listThreads({});
        const resources = docs.flatMap((doc) =>
          doc.threads.map((t) => ({ uri: `thread://${t.uid}`, name: `${doc.path} #${t.id}`, description: t.quote || undefined, mimeType: "application/json" })),
        );
        return { resources };
      },
    }),
    { title: "Thread", description: "One comment thread in full, with its block's source", mimeType: "application/json" },
    async (uri, { uid }) => {
      await ready;
      autoSync();
      const thread = threadJson(rel, threadOf(String(uid)));
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(thread, null, 2) }] };
    },
  );

  server.registerResource(
    "waiting",
    "threads://waiting",
    { title: "Waiting on you", description: "Every unresolved thread under the root whose next word is the agent's", mimeType: "application/json" },
    async (uri) => {
      await ready;
      const value = listThreads({ waiting_on: "agent", full: true });
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(value, null, 2) }] };
    },
  );

  server.registerResource(
    "show_spec_app",
    SHELL_URI,
    { title: "Spec App", description: "The App show_spec draws in the chat", mimeType: APP_MIME },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: APP_MIME, text: SHELL_HTML }] }),
  );

  /** One spec's page for the App, named by a root-relative path. */
  function specPage(arg) {
    const file = underRoot(arg);
    const text = readSpec(file);
    if (text === null) throw new ToolError(`No spec ${arg} under the root`);
    const relPath = rel(keyOf(file));
    const threads = listThreads({ paths: [relPath] }).docs[0]?.threads ?? [];
    return { path: relPath, uri: specPageUri(relPath), threads: threads.length, html: specAppHtml(relPath, text, threads) };
  }

  server.registerResource(
    "spec_page",
    new ResourceTemplate("ui://mdview/spec/{+path}", { list: undefined, complete: { path: completeSpecPath } }),
    { title: "Spec page", description: "One spec and its unresolved threads, as the spec App shows them", mimeType: APP_MIME },
    async (uri, { path: raw }) => {
      await ready;
      return { contents: [{ uri: uri.href, mimeType: APP_MIME, text: specPage(specPath(raw)).html }] };
    },
  );

  // Hosts such as Grok Bot let an App call its server's tools but not read resources, so the App loads its page with this tool.
  server.registerTool(
    PAGE_TOOL,
    {
      title: "Spec page",
      description: "The spec App's page for one spec, as HTML. Only the App calls it; show_spec is the tool for showing a spec.",
      inputSchema: {
        path: z.string().optional().describe("The spec, relative to the root"),
        uri: z.string().optional().describe("The page's ui://mdview/spec/ URI, as show_spec returns it"),
      },
      outputSchema: { path: z.string(), uri: z.string(), threads: z.number().int() },
      annotations: READ_ONLY,
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ path: arg, uri }) => {
      await ready;
      let relPath = arg;
      if (relPath === undefined) {
        if (!uri?.startsWith(SPEC_PAGE_PREFIX)) throw new ToolError(`spec_page needs a path or a ${SPEC_PAGE_PREFIX} URI`);
        relPath = specPath(uri.slice(SPEC_PAGE_PREFIX.length));
      }
      const { html, ...page } = specPage(relPath);
      return { content: [{ type: "text", text: html }], structuredContent: page };
    },
  );

  if (rules) {
    server.registerResource(
      "rules",
      "rules://spec-owner",
      { title: "Process rules", description: "How this agent owns and answers specs", mimeType: "text/markdown" },
      async (uri) => {
        const text = readOrNull(rules);
        if (text === null) throw new ToolError(`The rules file is gone: ${rules}`);
        return { contents: [{ uri: uri.href, mimeType: "text/markdown", text }] };
      },
    );
  }
  const rulesStep = rules ? "Read rules://spec-owner first and follow it." : "No process rules are configured, so follow the spec's own instructions.";

  server.registerPrompt(
    "answer_threads",
    {
      title: "Answer my threads",
      description: "Answer every thread waiting on this agent, in one spec or all of them",
      argsSchema: { path: completable(z.string().optional(), completeSpecPath) },
    },
    async ({ path: relPath }) => {
      await ready;
      if (relPath) specText(relPath);
      return {
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              rulesStep,
              `Read threads://waiting${relPath ? ` and keep the threads on ${relPath}` : ""}. For each thread, read its thread:// resource, then answer it with reply,`,
              "or edit the spec and call suggest_resolve saying what changed. Never resolve a thread; only the human does.",
              "When none are left, call wait_for_threads, and answer what it returns.",
            ].join(" "),
          },
        },
      ],
      };
    },
  );

  server.registerPrompt(
    "start_spec",
    {
      title: "Start a spec",
      description: "Draft a new spec under the root and ask the human to review it",
      argsSchema: {
        name: z
          .string()
          .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "a kebab-case name")
          .describe("A short kebab-case name for the spec"),
        ask: z.string().optional().describe("What the human asked for"),
      },
    },
    async ({ name, ask }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              rulesStep,
              `Draft the spec ${name}/${name}.md under the root, with front matter that says type: spec, its owners and status: draft,`,
              "and a task-list item \"- [ ] Approved by <the human>\" near the top.",
              ask ? `The ask: ${ask}` : "",
              "Then use add_thread to ask the human anything you need, and wait_for_threads for the answers. It is approved only when approval_status says so.",
            ]
              .filter(Boolean)
              .join(" "),
          },
        },
      ],
    }),
  );

  const paths = z.array(z.string()).optional().describe("Docs or folders, relative to the root (default: the whole root)");
  const threadRef = z.string().describe("The thread's uid (the same in every copy of the store) or its local id");
  const message = z.string().trim().min(1).max(MAX_MESSAGE).describe("The message, in Markdown");
  const syncError = z.string().optional().describe("Why the sync around this call failed; the change is stored here but hasn't reached the other copies");
  const threadOut = { thread: z.object({}).passthrough(), syncError };
  const docsOut = { docs: z.array(z.object({}).passthrough()), syncError };

  server.registerTool(
    "list_threads",
    {
      title: "List threads",
      description: "Unresolved threads under docs or folders, with whose turn each is and where it sits. The same data as threads://waiting, for clients that don't read resources.",
      inputSchema: {
        paths,
        waiting_on: z.enum(["agent", "human"]).optional().describe("Keep only the threads waiting on this side"),
        full: z.boolean().optional().describe("Include each block's source and every message's details"),
        all: z.boolean().optional().describe("Include resolved threads"),
      },
      outputSchema: docsOut,
      annotations: reads,
    },
    async (args, extra) => {
      await ready;
      const synced = autoSync();
      return jsonResult({ ...listThreads(args), ...synced });
    },
  );

  server.registerTool(
    "reply",
    {
      title: "Reply",
      description: "Adds a message to a thread as this agent. It then waits on the human.",
      inputSchema: { thread: threadRef, message },
      outputSchema: threadOut,
      annotations: WRITES_STORE,
    },
    async ({ thread, message: body }, extra) => {
      await ready;
      const { thread: t } = threadOf(thread);
      if (t.status === "resolved") throw new ToolError(`Thread ${thread} is resolved, and only a human reopens it`);
      store.reply(t.id, body, author);
      return jsonResult({ thread: threadJson(rel, store.thread(t.id), { full: false }), ...autoSync() });
    },
  );

  server.registerTool(
    "suggest_resolve",
    {
      title: "Suggest resolving",
      description: "Marks a thread suggested resolved, saying what changed. Only the human resolves it.",
      inputSchema: { thread: threadRef, message },
      outputSchema: threadOut,
      annotations: WRITES_STORE,
    },
    async ({ thread, message: body }, extra) => {
      await ready;
      const { thread: t } = threadOf(thread);
      store.setStatus(t.id, "suggested", author, body);
      return jsonResult({ thread: threadJson(rel, store.thread(t.id), { full: false }), ...autoSync() });
    },
  );

  server.registerTool(
    "add_thread",
    {
      title: "Start a thread",
      description: "Starts a thread on a doc's block, named by a line in it or a quote from it, to ask the human something.",
      inputSchema: {
        path: z.string().describe("The doc, relative to the root"),
        line: z.number().int().min(1).optional().describe("A line in the block"),
        quote: z.string().max(MAX_MESSAGE).optional().describe("Text that only one block contains"),
        message,
      },
      outputSchema: threadOut,
      annotations: WRITES_STORE,
    },
    async ({ path: relPath, line, quote, message: body }, extra) => {
      await ready;
      if (line === undefined && quote === undefined) throw new ToolError("add_thread needs a line or a quote");
      const file = underRoot(relPath);
      const content = readSpec(file);
      if (content === null) throw new ToolError(`No doc ${relPath} under the root`);
      store.observe(keyOf(file), content);
      const id = store.createThread({ file: keyOf(file), content, line, quote: quote ?? "", body, author });
      return jsonResult({ thread: threadJson(rel, store.thread(id), { full: false }), ...autoSync() });
    },
  );

  server.registerTool(
    "wait_for_threads",
    {
      title: "Wait for threads",
      description: `Returns as soon as anything under the paths waits on this agent, with those threads in full, or after the timeout (at most ${MAX_WAIT_SECONDS} seconds). Answer every returned thread before waiting again.`,
      inputSchema: { paths, timeout_seconds: z.number().int().min(1).max(MAX_WAIT_SECONDS).optional() },
      outputSchema: { timedOut: z.boolean(), ...docsOut },
      annotations: reads,
    },
    async ({ paths: scopePaths = ["."], timeout_seconds: seconds = MAX_WAIT_SECONDS }, extra) => {
      await ready;
      const scope = waitingScope(scopePaths);
      const deadline = Date.now() + seconds * 1000;
      let synced = autoSync();
      let nextSync = Date.now() + SYNC_DURING_WAIT_MS;
      while (!store.waitingOnAgent(scope).length) {
        if (Date.now() >= deadline || extra?.signal?.aborted) return jsonResult({ timedOut: true, docs: [], ...synced });
        if (sync && Date.now() >= nextSync) {
          synced = autoSync();
          nextSync = Date.now() + SYNC_DURING_WAIT_MS;
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
      return jsonResult({ timedOut: false, ...listThreads({ paths: scopePaths, waiting_on: "agent", full: true }), ...synced });
    },
  );

  server.registerTool(
    "show_spec",
    {
      title: "Show a spec",
      description: "Shows a spec and its unresolved threads in the chat, as an inline App, with a plain-text summary for clients that can't draw it.",
      inputSchema: { path: z.string().describe("The spec, relative to the root") },
      outputSchema: { path: z.string(), uri: z.string(), threads: z.number().int() },
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: SHELL_URI } },
    },
    async ({ path: arg }) => {
      await ready;
      const file = underRoot(arg);
      const text = readSpec(file);
      if (text === null) throw new ToolError(`No spec ${arg} under the root`);
      const relPath = rel(keyOf(file));
      const threads = listThreads({ paths: [relPath] }).docs[0]?.threads ?? [];
      const uri = specPageUri(relPath);
      return {
        content: [{ type: "text", text: specSummary(relPath, text, threads) }],
        structuredContent: { path: relPath, uri, threads: threads.length },
      };
    },
  );

  server.registerTool(
    "list_specs",
    {
      title: "List specs",
      description: "Every spec under the root with its title, owners, status, whether this agent owns it, and how many threads wait on the agent.",
      inputSchema: {},
      outputSchema: { specs: z.array(z.object({}).passthrough()), truncated: z.boolean() },
      annotations: READ_ONLY,
    },
    async () => {
      await ready;
      const waiting = new Map(listThreads({ waiting_on: "agent" }).docs.map((d) => [d.path, d.threads.length]));
      const found = await specs();
      const list = found.specs.map(({ path: relPath, text, fields }) => ({
        path: relPath,
        title: fields.title || /^#\s+(.+)$/m.exec(splitFrontMatter(text).body)?.[1] || relPath,
        status: fields.status ?? null,
        owners: Array.isArray(fields.owners) ? fields.owners : [],
        owned: ownsSpec(fields, owner),
        waitingOnAgent: waiting.get(relPath) ?? 0,
      }));
      return jsonResult({ specs: list, truncated: found.truncated });
    },
  );

  server.registerTool(
    "approval_status",
    {
      title: "Approval status",
      description:
        'Whether a spec is approved: its Approved line\'s box is ticked, or a human wrote exactly "approved" (any case, an optional trailing . or !) in a thread on that line. Threads on older versions of the spec never count against it. Says why not otherwise.',
      inputSchema: { path: z.string().describe("The spec, relative to the root") },
      outputSchema: {
        path: z.string(),
        status: z.enum(["approved", "not_approved"]),
        reason: z.enum(["ticked", "approved", "no_approved_line", "no_thread", "not_literal"]),
        detail: z.string().optional(),
        thread: z.string().optional(),
        by: z.string().optional(),
        at: z.string().optional(),
        said: z.array(z.string()).optional(),
        approvedElsewhere: z.string().optional(),
        syncError,
      },
      annotations: reads,
    },
    async ({ path: relPath }, extra) => {
      await ready;
      const synced = autoSync();
      const { file, text } = specText(relPath);
      return jsonResult({ path: relPath, ...approvalOf(file, text), ...synced });
    },
  );

  if (sync) {
    server.registerTool(
      "sync",
      {
        title: "Sync",
        description: `Starts the configured sync for this store copy, or joins the one running, and returns its JSON if it ends within ${SYNC_TOOL_WAIT_MS / 1000} seconds; otherwise says it is still running. Fails when it rejected any change.`,
        inputSchema: {},
        annotations: WRITES_OUTSIDE,
      },
      async (_args, extra) => {
        const stopListening = syncer.listen(progressFor(extra));
        let timer;
        try {
          const done = await Promise.race([syncer.start(), new Promise((resolve) => (timer = setTimeout(resolve, SYNC_TOOL_WAIT_MS, null)))]);
          if (!done) return jsonResult({ running: true, detail: "The sync goes on in the background; tool calls don't wait for it." });
          if (done.busy) return jsonResult({ busy: true, detail: `Another sync is running, so this one will try again shortly: ${done.error}` });
          if (!done.ok) throw new ToolError(done.error);
          return jsonResult(done.result);
        } finally {
          clearTimeout(timer);
          stopListening();
        }
      },
    );
  }

  /** Whether the spec is approved, read the way approval_status reads it. */
  function approvalOf(file, text) {
    const key = keyOf(file);
    store.observe(key, text);
    return approvalStatus(text, store.threadsAt(key)?.threads ?? [], { human });
  }

  /**
   * How commit_spec confirms. A `confirm` argument naming the spec is the
   * confirmation for a client that can't show a prompt, and only an approved
   * spec takes it. Otherwise the client asks the human; a client that can't
   * ask, or that declines or cancels the prompt, gets no commit, since nothing
   * else would stand between the agent and the push.
   */
  function confirmFor(relPath, file, text, confirmArg) {
    const fallback = `call commit_spec again with confirm: ${JSON.stringify(relPath)} (only an approved spec takes it)`;
    if (confirmArg !== undefined) {
      if (path.posix.normalize(confirmArg) !== path.posix.normalize(relPath)) throw new ToolError(`confirm must name the spec being committed, ${relPath}`);
      const approval = approvalOf(file, text);
      if (approval.status !== "approved") throw new ToolError(`confirm commits only an approved spec, and approval_status says ${approval.reason}: ${approval.detail}`);
      return async () => true;
    }
    if (!server.server.getClientCapabilities()?.elicitation) {
      return async () => ({ reason: "needs confirmation", detail: `This client can't ask the human to confirm the commit. Once the human agrees, ${fallback}.` });
    }
    return async (prompt) => {
      const answer = await server.server.elicitInput({
        message: prompt,
        requestedSchema: { type: "object", properties: { confirm: { type: "boolean", title: "Commit and push" } }, required: ["confirm"] },
      });
      if (answer.action === "accept" && answer.content?.confirm === true) return true;
      // Hosts answer decline or cancel without showing the human anything, so this is no answer from the human.
      return { reason: "needs confirmation", detail: `The client answered ${answer.action} to the confirmation prompt, so the human hasn't confirmed the commit. Once the human agrees, ${fallback}.` };
    };
  }

  server.registerTool(
    "commit_spec",
    {
      title: "Commit a spec",
      description:
        "For a spec this agent owns: stages only the spec's folder, commits through the repository's hooks as \"<author>: <message>\", checks the commit touches only that folder, pulls with rebase and pushes. Specs in subfolders are left out. " +
        "The client asks the human to confirm; where it can't, or it declines or cancels the prompt (reason \"needs confirmation\"), pass confirm set to the spec's path after the human agrees, which only an approved spec takes. " +
        "When the folder is already committed, for example by an auto-backup, it says which commit holds it and writes nothing. Refuses if anything outside the folder is staged, the branch has unpushed commits, or a merge or rebase is under way.",
      inputSchema: {
        path: z.string().describe("The spec, relative to the root"),
        message: z.string().min(1).describe("The commit message, after the author"),
        confirm: z.string().optional().describe("The spec's path again: confirms the commit without a prompt, for a client that can't show one. Only an approved spec takes it"),
      },
      annotations: WRITES_OUTSIDE,
    },
    async ({ path: relPath, message, confirm: confirmArg }, extra) => {
      await ready;
      const { file, text } = specText(relPath);
      if (!owner) throw new ToolError("commit_spec needs --owner: without it, no spec counts as owned");
      // Owners come from the committed spec, so an edit can't make itself committable.
      const committed = await committedText(file);
      if (!ownsSpec(frontMatterFields(committed ?? text), owner)) throw new ToolError(`${relPath} is not owned by ${owner}`);
      const folder = path.dirname(file);
      if (folder === rootDir) throw new ToolError(`${relPath} sits at the root, so it has no folder of its own to commit`);
      const confirm = confirmFor(relPath, file, text, confirmArg);
      const exclude = (await specs()).specs
        .map((s) => path.dirname(path.join(rootDir, s.path)))
        .filter((dir) => dir !== folder && dir.startsWith(folder + path.sep));
      const result = await commitQueue(() => commitFolder({ folder, exclude, author: author.name, message, confirm, progress: progressFor(extra) }));
      return jsonResult(result);
    },
  );

  /** Tells the client when specs or threads come or go, so its resource list stays current. */
  function watchLists() {
    let last = null;
    let token = null;
    let uids = "";
    const timer = setInterval(async () => {
      if (!server.isConnected() || rootDir === undefined) return;
      if (store.changeToken() !== token) [token, uids] = [store.changeToken(), threadUids().join(",")];
      const next = `${uids}|${(await specFiles()).join("\n")}`;
      if (last !== null && next !== last) server.sendResourceListChanged();
      last = next;
    }, LIST_CHANGE_MS);
    timer.unref();
    return () => clearInterval(timer);
  }

  return { server, ready, watchLists, stopSyncing: () => syncer?.stop() };
}

const isFolder = (dir) => Boolean(fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory());

/** The client's first file:// workspace root, when it offers roots and that root is a folder here. */
async function clientRoot(server) {
  if (!server.server.getClientCapabilities()?.roots) return null;
  try {
    const { roots } = await server.server.listRoots();
    const first = roots.find((r) => r.uri.startsWith("file://"));
    const dir = first && fileURLToPath(first.uri);
    return dir && isFolder(dir) ? dir : null;
  } catch {
    return null;
  }
}

const DENIED = new Set(["EACCES", "EPERM", "EROFS"]);
// SQLite's primary result codes, the low byte of node:sqlite's errcode.
const SQLITE_READONLY = 8;
const SQLITE_CANTOPEN = 14;

const writable = (dir) => {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

/** Whether `error` says the store can't be written, as opposed to any other failure. */
function isReadOnly(error, home) {
  if (DENIED.has(error?.code)) return true;
  if (error?.code !== "ERR_SQLITE_ERROR") return false;
  const primary = error.errcode & 0xff;
  // CANTOPEN also means a missing or corrupt path, so it counts only when the folder itself refuses writes.
  return primary === SQLITE_READONLY || (primary === SQLITE_CANTOPEN && !writable(home));
}

const readOnlyError = (error, home) =>
  isReadOnly(error, home)
    ? new ToolError(
        `The comment store in ${home} is read-only to this server (${error.message}). A sandboxed client may let it write only inside the chat's workspace, which a chat not opened on a folder doesn't have: open the chat on a folder, or let the client's sandbox write ${home}.`,
      )
    : error;

/**
 * Turns a write the store can't make into an error that says why: a sandboxed
 * client, such as a chat that isn't opened on a folder, often lets the server
 * write only inside the client's workspace.
 */
function explainReadOnly(store, home) {
  const explain = (error) => readOnlyError(error, home);
  return new Proxy(store, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      return (...args) => {
        let result;
        try {
          result = value.apply(target, args);
        } catch (error) {
          throw explain(error);
        }
        return typeof result?.then === "function" ? result.catch((error) => Promise.reject(explain(error))) : result;
      };
    },
  });
}

/** --http's address and token, or why they won't do. */
function httpOptions(values, env) {
  if (!values.root) return "--http needs --root: an HTTP client offers no workspace root";
  let address;
  try {
    address = parseAddress(values.http);
  } catch (error) {
    return `--http: ${error.message}`;
  }
  if (values.token !== undefined && values["token-env"] !== undefined) return "pass --token or --token-env, not both";
  const variable = values["token-env"] ?? "MDVIEW_MCP_TOKEN";
  const token = values.token ?? env[variable];
  if (!token) return `--http needs a bearer token: set ${variable}`;
  if (token.length < MIN_TOKEN || /\s/.test(token)) return `the bearer token must be at least ${MIN_TOKEN} characters, with no spaces`;
  return { ...address, token };
}

/** Serves Streamable HTTP until SIGINT or SIGTERM, with one server per client session on the shared store. */
async function runHttp({ host, port, token }, options, err) {
  const syncer = options.sync ? backgroundSync(options.sync) : null;
  let failed = false;
  const onError = (error) => {
    failed = true;
    err.write(`mdview mcp: ${error.message}\n`);
  };
  let served;
  try {
    served = await serveHttp({
      host,
      port,
      token,
      onError,
      createSession() {
        const { server, watchLists } = createServer({ ...options, syncer });
        server.server.onerror = onError;
        const stopWatching = watchLists();
        return { server, close: stopWatching };
      },
    });
  } catch (error) {
    err.write(`mdview mcp: can't listen on ${host}:${port}: ${error.message}\n`);
    options.store.close();
    return 1;
  }
  err.write(`mdview mcp: serving ${served.url} (Streamable HTTP, bearer token required)\n`);
  const signal = await new Promise((resolve) => {
    for (const name of ["SIGINT", "SIGTERM"]) process.once(name, () => resolve(name));
  });
  err.write(`mdview mcp: stopping on ${signal}\n`);
  await served.close();
  syncer?.stop();
  options.store.close();
  return failed ? 1 : 0;
}

/** Runs `mdview mcp <args>` until the client closes stdin or its parent goes away. Returns an exit code. */
export async function runMcp(args, { env = process.env, err = process.stderr } = {}) {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        root: { type: "string" },
        "store-root": { type: "string" },
        owner: { type: "string" },
        human: { type: "string" },
        rules: { type: "string" },
        sync: { type: "string" },
        "local-only": { type: "boolean" },
        http: { type: "string" },
        "token-env": { type: "string" },
        token: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    }));
  } catch (error) {
    err.write(`mdview mcp: ${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    err.write(USAGE);
    return 0;
  }
  if (values["local-only"]) {
    const set = LOCAL_ONLY_REFUSES.filter((name) => env[name]);
    if (set.length) {
      err.write(`mdview mcp: --local-only refuses to start with ${set.join(", ")} set\n`);
      return 1;
    }
  }
  if (values.root && !isFolder(values.root)) {
    err.write(`mdview mcp: --root is not a folder: ${values.root}\n`);
    return 2;
  }
  const storeRoot = values["store-root"];
  if (storeRoot !== undefined && !path.isAbsolute(storeRoot)) {
    err.write(`mdview mcp: --store-root must be an absolute path: ${storeRoot}\n`);
    return 2;
  }
  if (env.MDVIEW_URL && !values["local-only"]) err.write("mdview mcp: serving the local store; MDVIEW_URL is ignored\n");

  if (values.rules && !fs.statSync(values.rules, { throwIfNoEntry: false })?.isFile()) {
    err.write(`mdview mcp: --rules is not a file: ${values.rules}\n`);
    return 2;
  }
  let http;
  if (values.http !== undefined) {
    http = httpOptions(values, env);
    if (typeof http === "string") {
      err.write(`mdview mcp: ${http}\n`);
      return 2;
    }
  } else if (values.token !== undefined || values["token-env"] !== undefined) {
    err.write("mdview mcp: --token and --token-env go with --http\n");
    return 2;
  }

  const home = storeHome(env);
  let opened;
  try {
    opened = await openStore(home);
  } catch (error) {
    if (!isReadOnly(error, home)) throw error;
    err.write(`mdview mcp: ${readOnlyError(error, home).message}\n`);
    return 1;
  }
  const store = explainReadOnly(opened, home);
  const author = { name: env.MDVIEW_AUTHOR || "agent", kind: "agent", session: env.MDVIEW_SESSION || env.CURSOR_CONVERSATION_ID || null };
  let setRoot;
  const root = values.root ? path.resolve(values.root) : new Promise((resolve) => (setRoot = resolve));
  const rules = values.rules && path.resolve(values.rules);
  const options = { store, root, author, storeRoot: storeRoot && path.normalize(storeRoot), owner: values.owner, human: values.human, rules, sync: values.sync };
  if (http) return runHttp(http, options, err);
  const { server, watchLists, stopSyncing } = createServer(options);
  if (setRoot) server.server.oninitialized = async () => setRoot((await clientRoot(server)) ?? process.cwd());
  let failed = false;
  server.server.onerror = (error) => {
    failed = true;
    err.write(`mdview mcp: ${error.message}\n`);
  };
  const stopWatching = watchLists();

  await server.connect(new StdioServerTransport());
  const why = await new Promise((resolve) => {
    server.server.onclose = () => resolve("the client closed the connection");
    for (const event of ["end", "close", "error"]) process.stdin.once(event, () => resolve(`stdin ${event === "error" ? "failed" : "closed"}`));
    // A wrapper (such as a sandbox launcher) can die without closing stdin; then the server is reparented.
    const parent = process.ppid;
    setInterval(() => process.ppid !== parent && resolve(`its parent (pid ${parent}) went away`), PARENT_CHECK_MS).unref();
  });
  if (env.MDVIEW_MCP_DEBUG) err.write(`mdview mcp: stopping, ${why}\n`);
  stopWatching();
  stopSyncing();
  store.close();
  return failed ? 1 : 0;
}
