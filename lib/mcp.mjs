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
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { isMarkdown, listMarkdown, resolveInRoot, toPosix } from "./files.mjs";
import { docKey, isWaitingOn, openStore, StoreError, storeHome } from "./store.mjs";

const USAGE = `Usage: mdview mcp [options]

Serves Markdown specs and their comment threads to an MCP client over stdio.
The client starts it; it reads only flags and the environment.

Options:
  --root <dir>    The folder of specs the server may see (default: the client's
                  first workspace root, or the current folder)
  --local-only    Refuse to start if MDVIEW_URL or a key variable is set
  -h, --help      Show this help

Environment:
  MDVIEW_HOME     The store's folder (default: ~/.mdview)
  MDVIEW_AUTHOR   The agent's name on its messages (default: agent)
`;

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
const LIST_CHANGE_MS = 2000;

const READ_ONLY = { readOnlyHint: true, openWorldHint: false };
const WRITES_STORE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

class ToolError extends Error {}

/** The parts of a thread an agent acts on, with its doc as a root-relative path. */
function threadJson(rel, result, { full = true } = {}) {
  const t = result.thread;
  const brief = {
    uid: t.uid,
    id: t.id,
    path: rel(result.doc),
    status: t.status,
    waitingOn: t.waitingOn,
    state: t.state,
    lines: t.lines,
    heading: t.heading,
    quote: t.quote,
    messages: t.messages.map((m) => ({ author: m.author, authorKind: m.authorKind, body: m.body, sentAt: m.sentAt })),
  };
  if (!full) return brief;
  return {
    ...brief,
    version: result.version.seq,
    latestVersion: result.version.latestSeq,
    source: t.source,
    madeOn: t.madeOn,
    nowReads: t.nowReads,
    messages: t.messages.map((m) => ({ uid: m.uid, id: m.id, author: m.author, authorKind: m.authorKind, body: m.body, sentAt: m.sentAt, versionSeq: m.versionSeq })),
  };
}

function jsonResult(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], structuredContent: value };
}

/** Runs a tool body, turning a refusal into a tool error the agent can read. */
function tool(fn) {
  return async (args, extra) => {
    try {
      return await fn(args, extra);
    } catch (error) {
      if (error instanceof ToolError || error instanceof StoreError) return { isError: true, content: [{ type: "text", text: error.message }] };
      throw error;
    }
  };
}

/**
 * The server, with the store and root it acts on. `root` may be a promise,
 * for a root that comes from the client's roots after it initializes.
 */
export function createServer({ store, root, author }) {
  let rootDir;
  const ready = Promise.resolve(root).then((dir) => (rootDir = fs.realpathSync(dir)));

  const inRoot = (key) => key === rootDir || key.startsWith(rootDir + path.sep);
  const rel = (key) => toPosix(path.relative(rootDir, key));

  /** A root-relative path as an absolute one under the root, or a refusal. */
  function underRoot(relPath) {
    const abs = resolveInRoot(rootDir, relPath ?? "");
    if (!abs || !inRoot(docKey(abs))) throw new ToolError(`${relPath} is outside the root`);
    return abs;
  }

  /** A thread by uid or id, refused unless its doc is under the root. */
  function threadOf(ref) {
    let result;
    try {
      store.observe(store.docOf(ref));
      result = store.thread(ref);
    } catch (error) {
      if (error instanceof StoreError) throw new ToolError(`No thread ${ref} under the root`);
      throw error;
    }
    if (!inRoot(result.doc)) throw new ToolError(`No thread ${ref} under the root`);
    return result;
  }

  /** Doc keys with threads under each path: a folder covers every doc inside it. */
  function docsAt(paths) {
    const keys = new Set();
    for (const relPath of paths) {
      const abs = underRoot(relPath);
      const stat = fs.statSync(abs, { throwIfNoEntry: false });
      if (stat?.isDirectory()) for (const key of store.docsUnder(abs)) keys.add(key);
      else if (stat || store.findDoc(abs)) keys.add(docKey(abs));
      else throw new ToolError(`No such file or folder: ${relPath}`);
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

  function waitingScope(paths) {
    const scope = { files: [], folders: [] };
    for (const relPath of paths) {
      const abs = underRoot(relPath);
      if (fs.statSync(abs, { throwIfNoEntry: false })?.isDirectory()) scope.folders.push(abs);
      else scope.files.push(abs);
    }
    return scope;
  }

  const server = new McpServer(
    { name: "mdview", version: "0.1.0" },
    {
      instructions:
        "Specs are Markdown files under one root, and people comment on them in mdview. Read threads://waiting for the threads waiting on you, " +
        "answer each with reply, or suggest_resolve once the spec says what was asked. Only a human resolves a thread.",
    },
  );

  server.registerResource(
    "spec",
    new ResourceTemplate("spec://{+path}", {
      list: async () => {
        await ready;
        const files = await listMarkdown(rootDir);
        return { resources: files.map((file) => ({ uri: `spec://${encodeURI(file)}`, name: file, mimeType: "text/markdown" })) };
      },
    }),
    { title: "Spec", description: "A Markdown spec under the root, front matter included", mimeType: "text/markdown" },
    async (uri, { path: raw }) => {
      await ready;
      const relPath = decodeURI(String(raw));
      const abs = isMarkdown(relPath) ? underRoot(relPath) : null;
      const text = abs && fs.statSync(abs, { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(abs, "utf8") : null;
      if (text === null) throw new ToolError(`No spec ${relPath} under the root`);
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text }] };
    },
  );

  server.registerResource(
    "thread",
    new ResourceTemplate("thread://{uid}", {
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

  const paths = z.array(z.string()).optional().describe("Docs or folders, relative to the root (default: the whole root)");
  const threadRef = z.string().describe("The thread's uid (the same in every copy of the store) or its local id");
  const message = z.string().min(1).describe("The message, in Markdown");
  const threadOut = { thread: z.object({}).passthrough() };
  const docsOut = { docs: z.array(z.object({}).passthrough()) };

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
      annotations: READ_ONLY,
    },
    tool(async (args) => {
      await ready;
      return jsonResult(listThreads(args));
    }),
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
    tool(async ({ thread, message: body }) => {
      await ready;
      const { thread: t } = threadOf(thread);
      store.reply(t.id, body, author);
      return jsonResult({ thread: threadJson(rel, store.thread(t.id), { full: false }) });
    }),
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
    tool(async ({ thread, message: body }) => {
      await ready;
      const { thread: t } = threadOf(thread);
      store.setStatus(t.id, "suggested", author, body);
      return jsonResult({ thread: threadJson(rel, store.thread(t.id), { full: false }) });
    }),
  );

  server.registerTool(
    "add_thread",
    {
      title: "Start a thread",
      description: "Starts a thread on a doc's block, named by a line in it or a quote from it, to ask the human something.",
      inputSchema: {
        path: z.string().describe("The doc, relative to the root"),
        line: z.number().int().min(1).optional().describe("A line in the block"),
        quote: z.string().optional().describe("Text that only one block contains"),
        message,
      },
      outputSchema: threadOut,
      annotations: WRITES_STORE,
    },
    tool(async ({ path: relPath, line, quote, message: body }) => {
      await ready;
      if (line === undefined && quote === undefined) throw new ToolError("add_thread needs a line or a quote");
      const file = underRoot(relPath);
      const content = isMarkdown(file) && fs.statSync(file, { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(file, "utf8") : null;
      if (content === null) throw new ToolError(`No doc ${relPath} under the root`);
      store.observe(file, content);
      const id = store.createThread({ file, content, line, quote: quote ?? "", body, author });
      return jsonResult({ thread: threadJson(rel, store.thread(id), { full: false }) });
    }),
  );

  server.registerTool(
    "wait_for_threads",
    {
      title: "Wait for threads",
      description: `Returns as soon as anything under the paths waits on this agent, with those threads in full, or after the timeout (at most ${MAX_WAIT_SECONDS} seconds). Answer every returned thread before waiting again.`,
      inputSchema: { paths, timeout_seconds: z.number().int().min(1).max(MAX_WAIT_SECONDS).optional() },
      outputSchema: { timedOut: z.boolean(), ...docsOut },
      annotations: READ_ONLY,
    },
    tool(async ({ paths: scopePaths = ["."], timeout_seconds: seconds = MAX_WAIT_SECONDS }, extra) => {
      await ready;
      const scope = waitingScope(scopePaths);
      const deadline = Date.now() + seconds * 1000;
      while (!store.waitingOnAgent(scope).length) {
        if (Date.now() >= deadline || extra?.signal?.aborted) return jsonResult({ timedOut: true, docs: [] });
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
      return jsonResult({ timedOut: false, ...listThreads({ paths: scopePaths, waiting_on: "agent", full: true }) });
    }),
  );

  /** Tells the client when specs or threads come or go, so its resource list stays current. */
  function watchLists() {
    let last = null;
    const timer = setInterval(async () => {
      if (!server.isConnected() || rootDir === undefined) return;
      const next = `${store.changeToken()}|${(await listMarkdown(rootDir)).join("\n")}`;
      if (last !== null && next !== last) server.sendResourceListChanged();
      last = next;
    }, LIST_CHANGE_MS);
    timer.unref();
    return () => clearInterval(timer);
  }

  return { server, ready, watchLists };
}

/** The client's first file:// workspace root, when it offers roots. */
async function clientRoot(server) {
  if (!server.server.getClientCapabilities()?.roots) return null;
  try {
    const { roots } = await server.server.listRoots();
    const first = roots.find((r) => r.uri.startsWith("file://"));
    return first ? fileURLToPath(first.uri) : null;
  } catch {
    return null;
  }
}

/** Runs `mdview mcp <args>` until the client closes stdin. Returns an exit code for a refused start. */
export async function runMcp(args, { env = process.env, err = process.stderr } = {}) {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: { root: { type: "string" }, "local-only": { type: "boolean" }, help: { type: "boolean", short: "h" } },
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
  if (values.root && !fs.statSync(values.root, { throwIfNoEntry: false })?.isDirectory()) {
    err.write(`mdview mcp: --root is not a folder: ${values.root}\n`);
    return 2;
  }

  const store = await openStore(storeHome(env));
  const author = { name: env.MDVIEW_AUTHOR || "agent", kind: "agent", session: env.MDVIEW_SESSION || env.CURSOR_CONVERSATION_ID || null };
  let setRoot;
  const root = values.root ? path.resolve(values.root) : new Promise((resolve) => (setRoot = resolve));
  const { server, watchLists } = createServer({ store, root, author });
  if (setRoot) server.server.oninitialized = async () => setRoot((await clientRoot(server)) ?? process.cwd());
  const stopWatching = watchLists();

  await server.connect(new StdioServerTransport());
  await new Promise((resolve) => {
    server.server.onclose = resolve;
    process.stdin.once("end", resolve);
  });
  stopWatching();
  store.close();
  return 0;
}
