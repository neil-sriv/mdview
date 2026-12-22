import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { openStore as openPeanut, Registry, STORE_FILE } from "peanut";
import { mdviewApp } from "../lib/peanut-app.mjs";
import { MAX_WAIT_SECONDS } from "../lib/mcp.mjs";
import { openStore } from "../lib/store.mjs";

const BIN = fileURLToPath(new URL("../bin/mdview.mjs", import.meta.url));
const HUMAN = { name: "adam", kind: "human" };
const SPEC = "---\ntitle: Alpha\n---\n# Alpha\n\nThe first paragraph.\n\nThe second paragraph.\n";

let dir;
let root;
let home;
let client;

function baseEnv() {
  const env = { ...process.env, MDVIEW_HOME: home, MDVIEW_AUTHOR: "spec-agent" };
  for (const name of ["MDVIEW_URL", "MDVIEW_AGENT_KEY", "MDVIEW_SESSION", "CURSOR_API_KEY"]) delete env[name];
  return env;
}

async function connect(args = ["--root", root], env = baseEnv()) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--disable-warning=ExperimentalWarning", BIN, "mcp", ...args],
    env,
    stderr: "pipe",
  });
  const c = new Client({ name: "mdview-test", version: "0" });
  await c.connect(transport);
  return c;
}

/** Writes as the human, straight to the store, as the viewer would. Returns the thread id. */
async function humanThread(file, quote, body) {
  const store = await openStore(home);
  try {
    const content = await fs.readFile(file, "utf8");
    store.observe(file, content);
    return store.createThread({ file, content, quote, body, author: HUMAN });
  } finally {
    store.close();
  }
}

function call(name, args) {
  return client.callTool({ name, arguments: args });
}

before(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mdview-mcp-")));
  root = path.join(dir, "specs");
  home = path.join(dir, "home");
  await fs.mkdir(path.join(root, "alpha"), { recursive: true });
  await fs.writeFile(path.join(root, "alpha", "alpha.md"), SPEC);
  await fs.writeFile(path.join(dir, "outside.md"), "# Outside\n\nNot in the root.\n");
  await humanThread(path.join(root, "alpha", "alpha.md"), "first paragraph", "Why first?");
  await humanThread(path.join(dir, "outside.md"), "Not in the root", "Hidden from the server");
  client = await connect();
});

after(async () => {
  await client?.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test("lists and reads the specs under the root, and nothing outside it", async () => {
  const { resources } = await client.listResources();
  const specs = resources.filter((r) => r.uri.startsWith("spec://")).map((r) => r.uri);
  assert.deepEqual(specs, ["spec://alpha/alpha.md"]);
  const read = await client.readResource({ uri: "spec://alpha/alpha.md" });
  assert.equal(read.contents[0].text, SPEC);
  await assert.rejects(client.readResource({ uri: "spec://../outside.md" }), /outside the root/);
});

test("thread resources and list_threads carry stable uids, and skip threads outside the root", async () => {
  const { resources } = await client.listResources();
  const threads = resources.filter((r) => r.uri.startsWith("thread://"));
  assert.equal(threads.length, 1);
  const thread = JSON.parse((await client.readResource({ uri: threads[0].uri })).contents[0].text);
  assert.equal(thread.path, "alpha/alpha.md");
  assert.equal(thread.waitingOn, "agent");
  assert.match(thread.source, /first paragraph/);
  assert.equal(`thread://${thread.uid}`, threads[0].uri);

  const waiting = JSON.parse((await client.readResource({ uri: "threads://waiting" })).contents[0].text);
  assert.deepEqual(waiting.docs.map((d) => d.path), ["alpha/alpha.md"]);

  const listed = (await call("list_threads", { waiting_on: "agent" })).structuredContent;
  assert.deepEqual(listed.docs[0].threads.map((t) => t.uid), [thread.uid]);
  const outside = await call("list_threads", { paths: [".."] });
  assert.equal(outside.isError, true);
});

test("tools: no resolve, reopen or delete, and reads are marked read-only", async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["add_thread", "approval_status", "commit_spec", "list_specs", "list_threads", "reply", "show_spec", "spec_page", "suggest_resolve", "wait_for_threads"]);
  for (const t of tools) {
    const reads = ["approval_status", "list_specs", "list_threads", "show_spec", "spec_page", "wait_for_threads"].includes(t.name);
    assert.equal(t.annotations.readOnlyHint, reads, t.name);
    assert.equal(t.annotations.openWorldHint, t.name === "commit_spec", t.name);
    for (const field of Object.keys(t.inputSchema.properties ?? {})) assert.doesNotMatch(field, /status|human|resolve/);
  }
});

test("reply adds the agent's message, and it shows in a second store after a merge", async () => {
  const [{ uid }] = (await call("list_threads", {})).structuredContent.docs[0].threads;
  const replied = (await call("reply", { thread: uid, message: "Because it sets up the rest." })).structuredContent.thread;
  assert.equal(replied.status, "open");
  assert.equal(replied.waitingOn, "human");
  assert.deepEqual(replied.messages.at(-1), { ...replied.messages.at(-1), author: "spec-agent", authorKind: "agent" });

  await fs.mkdir(path.join(dir, "copy"));
  const copy = await openPeanut({ registry: new Registry().register(mdviewApp), dir: path.join(dir, "copy") });
  try {
    copy.merge(path.join(home, STORE_FILE));
    const merged = copy.thread(uid);
    assert.equal(merged.thread.messages.at(-1).body, "Because it sets up the rest.");
  } finally {
    copy.close();
  }
});

test("suggest_resolve only suggests, and threads outside the root are refused", async () => {
  const [{ uid }] = (await call("list_threads", {})).structuredContent.docs[0].threads;
  const suggested = (await call("suggest_resolve", { thread: uid, message: "Explained in the intro." })).structuredContent.thread;
  assert.equal(suggested.status, "suggested");
  assert.equal(suggested.waitingOn, "human");

  const store = await openStore(home);
  const outsideId = store.threadsAt(path.join(dir, "outside.md")).threads[0].id;
  store.close();
  const refused = await call("reply", { thread: String(outsideId), message: "nope" });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /No thread .* under the root/);
});

test("add_thread starts a thread by quote, and refuses a doc outside the root", async () => {
  const added = (await call("add_thread", { path: "alpha/alpha.md", quote: "second paragraph", message: "Keep this?" })).structuredContent.thread;
  assert.equal(added.waitingOn, "human");
  assert.equal(added.messages[0].authorKind, "agent");
  const refused = await call("add_thread", { path: "../outside.md", line: 1, message: "nope" });
  assert.equal(refused.isError, true);
});

test("wait_for_threads times out at its limit, and returns on a new human message", async () => {
  const quiet = (await call("wait_for_threads", { timeout_seconds: 1 })).structuredContent;
  assert.deepEqual(quiet, { timedOut: true, docs: [] });

  const started = Date.now();
  const waiting = call("wait_for_threads", { paths: ["alpha"], timeout_seconds: 20 });
  await new Promise((resolve) => setTimeout(resolve, 300));
  await humanThread(path.join(root, "alpha", "alpha.md"), "Alpha", "Rename this?");
  const woke = (await waiting).structuredContent;
  assert.equal(woke.timedOut, false);
  assert.equal(woke.docs[0].threads[0].messages[0].body, "Rename this?");
  assert.ok(Date.now() - started < 5000);

  const tooLong = await call("wait_for_threads", { timeout_seconds: MAX_WAIT_SECONDS + 1 });
  assert.equal(tooLong.isError, true);
});

test("refuses a huge message, a reply on a resolved thread, a wait on a missing path, and lists no symlink out of the root", async () => {
  const huge = await call("add_thread", { path: "alpha/alpha.md", line: 1, message: "x".repeat(200_000) });
  assert.equal(huge.isError, true);

  const store = await openStore(home);
  const file = path.join(root, "alpha", "alpha.md");
  const id = store.createThread({ file, content: SPEC, quote: "Alpha", body: "Done?", author: HUMAN });
  store.setStatus(id, "resolved", HUMAN);
  store.close();
  const resolved = await call("reply", { thread: String(id), message: "One more thing" });
  assert.match(resolved.content[0].text, /is resolved, and only a human reopens it/);

  const typo = await call("wait_for_threads", { paths: ["alpah"], timeout_seconds: 1 });
  assert.match(typo.content[0].text, /No such file or folder: alpah/);

  await fs.symlink(path.join(dir, "outside.md"), path.join(root, "link.md"));
  try {
    const { resources } = await client.listResources();
    assert.deepEqual(resources.filter((r) => r.uri.startsWith("spec://")).map((r) => r.uri), ["spec://alpha/alpha.md"]);
  } finally {
    await fs.rm(path.join(root, "link.md"));
  }
});

test("--store-root must be absolute", () => {
  const res = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", BIN, "mcp", "--root", root, "--store-root", "specs"], {
    env: baseEnv(),
    encoding: "utf8",
    input: "",
  });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /--store-root must be an absolute path/);
});

test("--local-only refuses to start with MDVIEW_URL set", () => {
  const env = { ...baseEnv(), MDVIEW_URL: "https://example.test" };
  const res = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", BIN, "mcp", "--local-only", "--root", root], {
    env,
    encoding: "utf8",
    input: "",
  });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /--local-only refuses to start with MDVIEW_URL set/);
});

test("without --root, the root is the client's first workspace root", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--disable-warning=ExperimentalWarning", BIN, "mcp"],
    env: baseEnv(),
    cwd: dir,
  });
  const c = new Client({ name: "mdview-test", version: "0" }, { capabilities: { roots: {} } });
  c.setRequestHandler(ListRootsRequestSchema, async () => ({
    roots: [{ uri: `file://${path.join(root, "alpha")}`, name: "alpha" }],
  }));
  await c.connect(transport);
  try {
    const { resources } = await c.listResources();
    assert.deepEqual(resources.filter((r) => r.uri.startsWith("spec://")).map((r) => r.uri), ["spec://alpha.md"]);
  } finally {
    await c.close();
  }
});

test("a client root that isn't a folder here falls back to the current folder", async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: ["--disable-warning=ExperimentalWarning", BIN, "mcp"], env: baseEnv(), cwd: root });
  const c = new Client({ name: "mdview-test", version: "0" }, { capabilities: { roots: {} } });
  c.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: "file:///nonexistent/specs", name: "gone" }] }));
  await c.connect(transport);
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const { resources } = await c.listResources();
    assert.deepEqual(resources.filter((r) => r.uri.startsWith("spec://")).map((r) => r.uri), ["spec://alpha/alpha.md"]);
  } finally {
    await c.close();
  }
});

test("--store-root lines up a store synced from a machine that keeps the specs elsewhere", async () => {
  const macRoot = "/Users/someone/vault/specs";
  const macHome = path.join(dir, "mac-home");
  const store = await openStore(macHome);
  const macFile = path.join(macRoot, "alpha", "alpha.md");
  store.observe(macFile, SPEC);
  store.createThread({ file: macFile, content: SPEC, quote: "second paragraph", body: "From the Mac", author: HUMAN });
  store.close();
  const env = { ...baseEnv(), MDVIEW_HOME: macHome };

  const unmapped = await connect(["--root", root], env);
  try {
    assert.deepEqual((await unmapped.callTool({ name: "list_threads", arguments: {} })).structuredContent, { docs: [] });
  } finally {
    await unmapped.close();
  }

  const mapped = await connect(["--root", root, "--store-root", macRoot], env);
  try {
    const { resources } = await mapped.listResources();
    const thread = resources.find((r) => r.uri.startsWith("thread://"));
    assert.equal(thread.name, "alpha/alpha.md #1");
    const waiting = JSON.parse((await mapped.readResource({ uri: "threads://waiting" })).contents[0].text);
    assert.equal(waiting.docs[0].path, "alpha/alpha.md");
    assert.match(waiting.docs[0].threads[0].source, /second paragraph/);
    const uid = thread.uri.slice("thread://".length);
    const replied = await mapped.callTool({ name: "reply", arguments: { thread: uid, message: "From the VM" } });
    assert.equal(replied.structuredContent.thread.waitingOn, "human");
    await mapped.callTool({ name: "add_thread", arguments: { path: "alpha/alpha.md", quote: "first paragraph", message: "A new one" } });
    const woke = (await mapped.callTool({ name: "wait_for_threads", arguments: { paths: ["alpha"], timeout_seconds: 1 } })).structuredContent;
    assert.equal(woke.timedOut, true);
  } finally {
    await mapped.close();
  }

  const after = await openStore(macHome);
  try {
    assert.deepEqual(after.docsUnder(macRoot), [macFile]);
    assert.equal(after.threadsAt(macFile).threads.length, 2);
  } finally {
    after.close();
  }
});

test("with --store-root, the store reads only this root's copies: not the store-root folder, nor a symlink out of the root", async () => {
  const oldRoot = path.join(dir, "old");
  const oldHome = path.join(dir, "old-home");
  await fs.mkdir(path.join(oldRoot, "alpha"), { recursive: true });
  await fs.writeFile(path.join(oldRoot, "alpha", "alpha.md"), SPEC.replace("second", "OLD second"));
  await fs.writeFile(path.join(dir, "secret.md"), "# Secret\n\nThe first paragraph. SECRET\n");
  await fs.writeFile(path.join(oldRoot, "swap.md"), "# Swap\n\nThe first paragraph.\n");
  await fs.symlink(path.join(dir, "secret.md"), path.join(root, "swap.md"));
  const store = await openStore(oldHome);
  for (const name of ["alpha/alpha.md", "swap.md"]) {
    const file = path.join(oldRoot, name);
    const content = await fs.readFile(file, "utf8");
    store.observe(file, content);
    store.createThread({ file, content, quote: "first paragraph", body: "Why?", author: HUMAN });
  }
  store.close();

  const mapped = await connect(["--root", root, "--store-root", oldRoot], { ...baseEnv(), MDVIEW_HOME: oldHome });
  try {
    const listed = (await mapped.callTool({ name: "list_threads", arguments: { full: true } })).structuredContent;
    assert.doesNotMatch(JSON.stringify(listed), /SECRET/);
    const uid = listed.docs.find((d) => d.path === "alpha/alpha.md").threads[0].uid;
    await mapped.callTool({ name: "reply", arguments: { thread: uid, message: "From the root" } });
    await mapped.callTool({ name: "suggest_resolve", arguments: { thread: uid, message: "Done" } });
  } finally {
    await fs.rm(path.join(root, "swap.md"));
    await mapped.close();
  }
  const after = await openStore(oldHome);
  try {
    const versions = after.versions(path.join(oldRoot, "alpha", "alpha.md"));
    assert.equal(versions.length, 2);
    assert.equal(after.versionAt(path.join(oldRoot, "alpha", "alpha.md"), versions[0].seq).content, SPEC);
  } finally {
    after.close();
  }
});
