import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { bearerMatches, parseAddress } from "../lib/mcp-http.mjs";
import { openStore } from "../lib/store.mjs";

const BIN = fileURLToPath(new URL("../bin/mdview.mjs", import.meta.url));
const TOKEN = "test-token-0123456789abcdef";
const SPEC = "---\ntitle: Alpha\ntype: spec\n---\n# Alpha\n\nThe first paragraph.\n";

let dir;
let root;
let env;
let proc;
let url;
let stderr = "";

/** Runs `mdview mcp <args>` to its end, for the ways it refuses to start. */
function runCli(args, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", BIN, "mcp", ...args], { env: { ...env, ...extraEnv } });
    let err = "";
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("exit", (code) => resolve({ code, err }));
  });
}

before(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mdview-mcp-http-")));
  root = path.join(dir, "specs");
  await fs.mkdir(root);
  const file = path.join(root, "alpha.md");
  await fs.writeFile(file, SPEC);
  const store = await openStore(path.join(dir, "home"));
  store.observe(file, SPEC);
  store.createThread({ file, content: SPEC, quote: "first paragraph", body: "Why first?", author: { name: "adam", kind: "human" } });
  store.close();
  env = { ...process.env, MDVIEW_HOME: path.join(dir, "home"), MDVIEW_AUTHOR: "spec-agent" };
  delete env.MDVIEW_URL;
  delete env.MDVIEW_MCP_TOKEN;

  proc = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", BIN, "mcp", "--root", root, "--http", "127.0.0.1:0"], { env: { ...env, MDVIEW_MCP_TOKEN: TOKEN } });
  url = await new Promise((resolve, reject) => {
    proc.stderr.on("data", (chunk) => {
      stderr += chunk;
      const found = /serving (http:\/\/\S+)/.exec(stderr);
      if (found) resolve(found[1]);
    });
    proc.once("exit", (code) => reject(new Error(`mdview mcp --http exited ${code}: ${stderr}`)));
  });
});

after(async () => {
  if (proc?.exitCode === null) proc.kill("SIGKILL");
  await fs.rm(dir, { recursive: true, force: true });
});

async function connect(headers = { Authorization: `Bearer ${TOKEN}` }) {
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } });
  const client = new Client({ name: "mdview-http-test", version: "0" });
  await client.connect(transport);
  return { client, transport };
}

const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "curl", version: "0" } } };
const post = (body, headers = {}) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });

test("addresses: host:port, [v6]:port, :port or a port, with 127.0.0.1 as the default host", () => {
  assert.deepEqual(parseAddress("8787"), { host: "127.0.0.1", port: 8787 });
  assert.deepEqual(parseAddress(":8787"), { host: "127.0.0.1", port: 8787 });
  assert.deepEqual(parseAddress("100.101.102.103:8787"), { host: "100.101.102.103", port: 8787 });
  assert.deepEqual(parseAddress("[::1]:8787"), { host: "::1", port: 8787 });
  assert.deepEqual(parseAddress("mac.example.ts.net:0"), { host: "mac.example.ts.net", port: 0 });
  for (const bad of ["", "abc", "host:", "1:2:3", "70000", "::1:80", "http://h:1"]) assert.throws(() => parseAddress(bad), /not an address/, bad);
});

test("the bearer check takes only the exact token", () => {
  assert.equal(bearerMatches(`Bearer ${TOKEN}`, TOKEN), true);
  assert.equal(bearerMatches(`bearer ${TOKEN}`, TOKEN), true);
  for (const header of [undefined, "", TOKEN, `Basic ${TOKEN}`, `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(1)}`, "Bearer ", `Bearer ${TOKEN} extra`]) {
    assert.equal(bearerMatches(header, TOKEN), false, String(header));
  }
});

test("--http refuses to start without --root, a token, or a long enough one, and keeps the token flags to --http", async () => {
  const cases = [
    [["--http", ":0"], { MDVIEW_MCP_TOKEN: TOKEN }, /--http needs --root/],
    [["--root", "ROOT", "--http", ":0"], {}, /needs a bearer token: set MDVIEW_MCP_TOKEN/],
    [["--root", "ROOT", "--http", ":0", "--token-env", "SPEC_TOKEN"], { MDVIEW_MCP_TOKEN: TOKEN }, /set SPEC_TOKEN/],
    [["--root", "ROOT", "--http", ":0"], { MDVIEW_MCP_TOKEN: "short" }, /at least 16 characters/],
    [["--root", "ROOT", "--http", "nowhere"], { MDVIEW_MCP_TOKEN: TOKEN }, /--http: not an address: nowhere/],
    [["--root", "ROOT", "--http", ":0", "--token", TOKEN, "--token-env", "X"], {}, /not both/],
    [["--root", "ROOT", "--token-env", "X"], {}, /go with --http/],
  ];
  for (const [args, extra, message] of cases) {
    const { code, err } = await runCli(args.map((a) => (a === "ROOT" ? root : a)), extra);
    assert.equal(code, 2, args.join(" "));
    assert.match(err, message);
    assert.doesNotMatch(err, new RegExp(TOKEN));
  }
});

test("every request without the right bearer token gets 401, whatever its method or path", async () => {
  const wrong = [{}, { authorization: "Bearer wrong-token-0123456789" }, { authorization: `Basic ${TOKEN}` }, { authorization: TOKEN }];
  for (const headers of wrong) {
    const res = await post(initialize, headers);
    assert.equal(res.status, 401, JSON.stringify(headers));
    assert.equal(res.headers.get("www-authenticate"), 'Bearer realm="mdview"');
    assert.equal((await res.json()).error.code, -32001);
  }
  for (const method of ["GET", "DELETE"]) assert.equal((await fetch(url, { method })).status, 401, method);
  assert.equal((await fetch(new URL("/elsewhere", url))).status, 401);
  await assert.rejects(connect({ Authorization: "Bearer wrong-token-0123456789" }), /401|Unauthorized/);
});

test("with the token: a wrong path is 404, a call outside a session 400, an unknown session 404", async () => {
  const auth = { authorization: `Bearer ${TOKEN}` };
  assert.equal((await fetch(new URL("/elsewhere", url), { headers: auth })).status, 404);
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, auth)).status, 400);
  assert.equal((await fetch(url, { headers: { ...auth, accept: "text/event-stream" } })).status, 400);
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { ...auth, "mcp-session-id": "nope" })).status, 404);
  const garbled = await fetch(url, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{not json" });
  assert.equal(garbled.status, 400);
});

test("an authenticated client initializes, lists tools, and calls show_spec, spec_page and reply", async () => {
  const { client, transport } = await connect();
  assert.equal(client.getServerVersion().name, "mdview");
  assert.match(transport.sessionId, /^[0-9a-f-]{36}$/);
  const { tools } = await client.listTools();
  assert.ok(tools.some((t) => t.name === "show_spec"));
  assert.deepEqual(tools.find((t) => t.name === "spec_page")._meta, { ui: { visibility: ["app"] } });

  const shown = await client.callTool({ name: "show_spec", arguments: { path: "alpha.md" } });
  assert.deepEqual(shown.structuredContent, { path: "alpha.md", uri: "ui://mdview/spec/alpha.md", threads: 1 });
  assert.match(shown.content[0].text, /^Alpha \(alpha\.md\): 1 unresolved thread/);
  const page = await client.callTool({ name: "spec_page", arguments: { uri: shown.structuredContent.uri } });
  assert.match(page.content[0].text, /<h1[^>]*>Alpha<\/h1>/);
  assert.match(page.content[0].text, /Why first\?/);
  const shell = await client.readResource({ uri: "ui://mdview/show-spec" });
  assert.match(shell.contents[0].text, /tools\/call/);

  const [{ uid }] = (await client.callTool({ name: "list_threads", arguments: {} })).structuredContent.docs[0].threads;
  const replied = await client.callTool({ name: "reply", arguments: { thread: uid, message: "Over HTTP." } });
  assert.equal(replied.structuredContent.thread.messages.at(-1).body, "Over HTTP.");

  // A second session sees the first one's write.
  const other = await connect();
  const seen = (await other.client.callTool({ name: "list_threads", arguments: {} })).structuredContent.docs[0].threads[0];
  assert.equal(seen.messages.at(-1).body, "Over HTTP.");
  assert.notEqual(other.transport.sessionId, transport.sessionId);

  await transport.terminateSession();
  await client.close();
  const ended = await post({ jsonrpc: "2.0", id: 9, method: "tools/list" }, { authorization: `Bearer ${TOKEN}`, "mcp-session-id": transport.sessionId, "mcp-protocol-version": "2025-06-18" });
  assert.equal(ended.status, 404);
  await other.client.close();
});

test("SIGTERM stops the server cleanly", async () => {
  const exited = new Promise((resolve) => proc.once("exit", resolve));
  proc.kill("SIGTERM");
  assert.equal(await exited, 0);
  assert.match(stderr, /stopping on SIGTERM/);
  assert.doesNotMatch(stderr, new RegExp(TOKEN));
  await assert.rejects(fetch(url));
});
