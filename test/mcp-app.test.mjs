import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { APP_MIME, MAX_APP_BYTES, specAppHtml } from "../lib/mcp-app.mjs";
import { openStore } from "../lib/store.mjs";

const BIN = fileURLToPath(new URL("../bin/mdview.mjs", import.meta.url));

let dir;
let client;

before(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mdview-mcp-app-")));
  const root = path.join(dir, "specs");
  await fs.mkdir(root);
  const file = path.join(root, "alpha.md");
  const content = "---\ntitle: Alpha <spec>\n---\n# Alpha\n\nThe first paragraph.\n";
  await fs.writeFile(file, content);
  await fs.writeFile(path.join(root, "long.md"), `# Long\n\n${"word ".repeat(80_000)}\n`);
  const store = await openStore(path.join(dir, "home"));
  store.observe(file, content);
  store.createThread({ file, content, quote: "first paragraph", body: "Why <first>?", author: { name: "adam", kind: "human" } });
  store.close();

  const env = { ...process.env, MDVIEW_HOME: path.join(dir, "home"), MDVIEW_AUTHOR: "spec-agent" };
  delete env.MDVIEW_URL;
  client = new Client({ name: "mdview-test", version: "0" });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: ["--disable-warning=ExperimentalWarning", BIN, "mcp", "--root", root], env }),
  );
});

after(async () => {
  await client?.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test("show_spec returns an inline mcp-app resource under the size cap, and a text summary", async () => {
  const result = await client.callTool({ name: "show_spec", arguments: { path: "alpha.md" } });
  const [summary, app] = result.content;
  assert.equal(summary.type, "text");
  assert.match(summary.text, /^Alpha <spec> \(alpha\.md\): 1 unresolved thread\n- #1 open, waiting on agent, line 6: adam: Why <first>\?$/);
  assert.equal(app.type, "resource");
  assert.equal(app.resource.mimeType, APP_MIME);
  assert.equal(app.resource.uri, "ui://mdview/spec/alpha.md");
  assert.ok(Buffer.byteLength(app.resource.text) < MAX_APP_BYTES);
  assert.match(app.resource.text, /<h1>Alpha &lt;spec&gt;<\/h1>/);
  assert.match(app.resource.text, /Why &lt;first&gt;\?/);
  assert.doesNotMatch(app.resource.text, /<script/);
});

test("show_spec cuts a long spec to fit, and refuses a path outside the root", async () => {
  const long = await client.callTool({ name: "show_spec", arguments: { path: "long.md" } });
  assert.ok(Buffer.byteLength(long.content[1].resource.text) < MAX_APP_BYTES);
  assert.match(long.content[1].resource.text, /cut to fit the chat/);
  const refused = await client.callTool({ name: "show_spec", arguments: { path: "../specs/../outside.md" } });
  assert.equal(refused.isError, true);
  const dotted = await client.callTool({ name: "show_spec", arguments: { path: "./alpha.md" } });
  assert.equal(dotted.content[1].resource.uri, "ui://mdview/spec/alpha.md");
});

test("long threads and a spec that grows when escaped still fit under the cap", () => {
  const thread = (id, body) => ({ id, uid: `u${id}`, status: "open", waitingOn: "agent", lines: [1, 1], quote: "", messages: [{ author: "adam", authorKind: "human", body }] });
  const many = specAppHtml("a.md", "# A\n", Array.from({ length: 400 }, (_, i) => thread(i + 1, "z".repeat(800))));
  assert.ok(Buffer.byteLength(many) < MAX_APP_BYTES);
  assert.match(many, /\d+ more threads aren't shown/);
  const escaped = specAppHtml("b.md", "<".repeat(300_000), [thread(1, "y".repeat(300_000))]);
  assert.ok(Buffer.byteLength(escaped) < MAX_APP_BYTES);
  assert.match(escaped, /cut to fit the chat/);
});
