import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { APP_MIME, APP_TOOLS, MAX_APP_BYTES, PAGE_TOOL, SHELL_URI, specAppHtml } from "../lib/mcp-app.mjs";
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
  // beta: a ticked Approved line with a thread on it, and a thread whose block changed since.
  const beta = path.join(root, "beta.md");
  const before = "# Beta\n\n- [x] Approved by Neil\n\nOld text.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n";
  await fs.writeFile(beta, before);
  store.observe(beta, before);
  store.createThread({ file: beta, content: before, quote: "Approved by Neil", body: "approved", author: { name: "adam", kind: "human" } });
  store.createThread({ file: beta, content: before, quote: "Old text.", body: "Reword this", author: { name: "adam", kind: "human" } });
  const after = before.replace("Old text.", "New text.");
  await fs.writeFile(beta, after);
  store.observe(beta, after);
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

/** The spec page show_spec points its App at, read the way the App reads it. */
async function page(spec) {
  const result = await client.callTool({ name: "show_spec", arguments: { path: spec } });
  const { contents } = await client.readResource({ uri: result.structuredContent.uri });
  assert.equal(contents[0].mimeType, APP_MIME);
  return contents[0].text;
}

test("show_spec names its App in tools/list, and the App is a ui:// resource", async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.find((t) => t.name === "show_spec")._meta, { ui: { resourceUri: SHELL_URI } });
  const { contents } = await client.readResource({ uri: SHELL_URI });
  assert.equal(contents[0].mimeType, APP_MIME);
  assert.match(contents[0].text, /resources\/read/);
});

test("show_spec returns a text summary and the page's URI, and the page fits under the size cap", async () => {
  const result = await client.callTool({ name: "show_spec", arguments: { path: "alpha.md" } });
  assert.equal(result.content.length, 1);
  assert.match(result.content[0].text, /^Alpha <spec> \(alpha\.md\): 1 unresolved thread\n- #1 open, waiting on agent, line 6: adam: Why <first>\?$/);
  assert.deepEqual(result.structuredContent, { path: "alpha.md", uri: "ui://mdview/spec/alpha.md", threads: 1 });
  const html = await page("alpha.md");
  assert.ok(Buffer.byteLength(html) < MAX_APP_BYTES);
  assert.match(html, /<title>Alpha &lt;spec&gt;<\/title>/);
  assert.match(html, /Why &lt;first&gt;\?/);
  assert.doesNotMatch(html, /<script/);
});

test("show_spec cuts a long spec to fit, and refuses a path outside the root", async () => {
  const long = await page("long.md");
  assert.ok(Buffer.byteLength(long) < MAX_APP_BYTES);
  assert.match(long, /cut to fit the chat/);
  const refused = await client.callTool({ name: "show_spec", arguments: { path: "../specs/../outside.md" } });
  assert.equal(refused.isError, true);
  await assert.rejects(client.readResource({ uri: "ui://mdview/spec/..%2Foutside.md" }));
  const dotted = await client.callTool({ name: "show_spec", arguments: { path: "./alpha.md" } });
  assert.equal(dotted.structuredContent.uri, "ui://mdview/spec/alpha.md");
});

test("spec_page is a read-only tool only the App sees, and returns the same page as resources/read", async () => {
  const { tools } = await client.listTools();
  const tool = tools.find((t) => t.name === PAGE_TOOL);
  assert.deepEqual(tool._meta, { ui: { visibility: ["app"] } });
  assert.equal(tool.annotations.readOnlyHint, true);
  for (const spec of ["alpha.md", "beta.md"]) {
    const byPath = await client.callTool({ name: PAGE_TOOL, arguments: { path: spec } });
    const uri = `ui://mdview/spec/${spec}`;
    assert.deepEqual(byPath.structuredContent, { path: spec, uri, threads: spec === "alpha.md" ? 1 : 2 });
    assert.equal(byPath.content.length, 1);
    assert.equal(byPath.content[0].text, await page(spec));
    const byUri = await client.callTool({ name: PAGE_TOOL, arguments: { uri } });
    assert.equal(byUri.content[0].text, byPath.content[0].text);
  }
});

test("spec_page's whole result fits under the App's tool-result cap, and it refuses what show_spec refuses", async () => {
  const long = await client.callTool({ name: PAGE_TOOL, arguments: { path: "long.md" } });
  assert.ok(Buffer.byteLength(JSON.stringify(long)) < MAX_APP_BYTES);
  assert.match(long.content[0].text, /cut to fit the chat/);
  const quoted = specAppHtml("q.md", `# Q\n\n${'"quoted" \\ line\n'.repeat(40_000)}`, []);
  assert.ok(Buffer.byteLength(JSON.stringify({ content: [{ type: "text", text: quoted }] })) < MAX_APP_BYTES);
  for (const args of [{ path: "../outside.md" }, { uri: "ui://mdview/spec/..%2Foutside.md" }, { uri: "spec://alpha.md" }, {}, { path: "missing.md" }]) {
    const refused = await client.callTool({ name: PAGE_TOOL, arguments: args });
    assert.equal(refused.isError, true, JSON.stringify(args));
  }
});

test("the App loads its page with tools/call, falls back to resources/read, and calls no tool that approves, resolves or commits", async () => {
  const { contents } = await client.readResource({ uri: SHELL_URI });
  const shell = contents[0].text;
  assert.match(shell, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'">/);
  assert.ok(shell.indexOf('request("tools/call"') < shell.indexOf('request("resources/read"'));
  assert.deepEqual(APP_TOOLS, ["spec_page", "add_thread", "reply", "suggest_resolve"]);
  assert.match(shell, /const TOOLS = \["spec_page","add_thread","reply","suggest_resolve"\];/);
  assert.doesNotMatch(shell, /commit_spec|approval_status|resolve_thread|<form\b/);
});

test("long threads and a spec that grows when escaped still fit under the cap", () => {
  const thread = (id, body) => ({ id, uid: `u${id}`, status: "open", waitingOn: "agent", lines: [1, 1], quote: "", messages: [{ author: "adam", authorKind: "human", body }] });
  const many = specAppHtml("a.md", "# A\n", Array.from({ length: 400 }, (_, i) => thread(i + 1, "z".repeat(800))));
  assert.ok(Buffer.byteLength(many) < MAX_APP_BYTES);
  assert.match(many, /long messages are shortened|\d+ more threads aren't shown/);
  const escaped = specAppHtml("b.md", "<".repeat(300_000), [thread(1, "y".repeat(300_000))]);
  assert.ok(Buffer.byteLength(escaped) < MAX_APP_BYTES);
  assert.match(escaped, /cut to fit the chat/);
});

test("the App renders the spec as mdview does, with each card just before its block", async () => {
  const html = await page("alpha.md");
  assert.match(html, /<h1[^>]*id="alpha"[^>]*>Alpha<\/h1>/);
  assert.match(html, /<aside class="thread open agent" data-uid="[^"]+" data-id="1"><header>#1 · open · waiting on agent · line 6<\/header>.*?<\/aside><p data-block="\d+">The first paragraph\.<\/p>/s);
  assert.match(html, /<p>Why &lt;first&gt;\?<\/p>/);
});

test("the App shows the Approved line's state, and outdated threads apart", async () => {
  const html = await page("beta.md");
  assert.match(html, /<div class="approval ticked">☑ Approved by Neil · line 3 · 1 thread on it<\/div>/);
  assert.match(html, /<input class="task-list-item-checkbox" checked="" disabled="" type="checkbox"> Approved by Neil/);
  assert.doesNotMatch(html, /&lt;label&gt;/);
  const [placed, older] = html.split('<h2 class="older">On older versions</h2>');
  assert.match(placed, /<table/);
  assert.doesNotMatch(placed, /Reword this/);
  assert.match(older, /<section class="thread open agent" data-uid="[^"]+" data-id="\d+"><header>#\d+ · open · waiting on agent · outdated<\/header>/);
  assert.match(older, /Reword this/);
});

test("the App runs no script and offers no control that writes", async () => {
  for (const spec of ["alpha.md", "beta.md", "long.md"]) {
    const html = await page(spec);
    assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'">/);
    assert.doesNotMatch(html, /<(script|form|button|textarea)\b/);
    for (const input of html.match(/<input\b[^>]*>/g) ?? []) assert.match(input, /disabled="" type="checkbox"/);
  }
});

const thread = (id, blockIndex, body, extra = {}) => ({
  id,
  uid: `u${id}`,
  status: "open",
  waitingOn: "agent",
  state: "current",
  lines: blockIndex === null ? null : [1, 1],
  blockIndex,
  quote: "",
  messages: [{ author: "adam", authorKind: "human", body }],
  ...extra,
});

test("the spec's raw HTML shows as text, so it can't navigate, submit, restyle or move a card", () => {
  const text =
    '# Raw\n\n<meta http-equiv="refresh" content="0;url=https://evil.example">\n\n<form action="https://evil.example"><button>Go</button></form>\n\n' +
    '<base href="https://evil.example/">\n\n<style>.approval{display:none}</style>\n\nA <span data-block="1">span</span> here.\n\nThe target.\n';
  const html = specAppHtml("raw.md", text, [thread(1, 2, "On the target")]);
  const body = html.slice(html.indexOf("<body>"));
  assert.doesNotMatch(body, /<(meta|form|button|base|style)\b|<span data-block/);
  assert.match(body, /&lt;meta http-equiv=&quot;refresh&quot;/);
  assert.match(body, /<aside class="thread open agent" data-uid="u1" data-id="1">.*?On the target.*?<\/aside><p data-block="2">The target\.<\/p>/s);
});

test("task-list items draw as disabled checkboxes, and raw HTML that looks like one stays text", () => {
  const text =
    "# Tasks\n\n- [x] Approved by Neil\n- [ ] Not yet <b>bold</b>\n\n" +
    '<label><input class="task-list-item-checkbox" disabled="" type="checkbox">fake</label>\n\n' +
    '- <label><input class="task-list-item-checkbox" disabled="" type="checkbox"> in a plain item</label>\n';
  const body = specAppHtml("tasks.md", text, []).split("<article>")[1];
  assert.match(body, /<li class="task-list-item"[^>]*><label><input class="task-list-item-checkbox" checked="" disabled="" type="checkbox"> Approved by Neil<\/label><\/li>/);
  assert.match(body, /<label><input class="task-list-item-checkbox" disabled="" type="checkbox"> Not yet &lt;b&gt;bold&lt;\/b&gt;<\/label>/);
  assert.equal(body.match(/<input\b/g).length, 2);
  assert.match(body, /&lt;label&gt;&lt;input class=&quot;task-list-item-checkbox&quot; disabled=&quot;&quot; type=&quot;checkbox&quot;&gt;fake/);
  assert.match(body, /&lt;label&gt;&lt;input class=&quot;task-list-item-checkbox&quot; disabled=&quot;&quot; type=&quot;checkbox&quot;&gt; in a plain item/);
});

test("in dark mode the Approved banner, threads and code get dark backgrounds", () => {
  const style = specAppHtml("s.md", "# S\n\n- [x] Approved\n", []).match(/<style>([\s\S]*?)<\/style>/)[1];
  const dark = style.indexOf("@media (prefers-color-scheme:dark)");
  // Same-specificity rules later in the sheet would win, so the dark ones come last.
  for (const light of [".approval.ticked{background:#dafbe1}", ".thread{border:1px solid #d0d7de", "pre{padding:8px"]) assert.ok(style.indexOf(light) < dark, light);
  assert.match(style.slice(dark), /\.approval\{background:#3b2e00\}\.approval\.ticked\{background:#0f3d1e\}/);
});

test("the Approved banner reads the box from the first real Approved line", () => {
  const fenced = "# S\n\n```\n- [x] Approved in a code block\n```\n\n- [ ] Approved, see [x] below\n";
  assert.match(specAppHtml("s.md", fenced, []), /<div class="approval ">☐ Approved, see \[x\] below · line 7 · 0 threads on it<\/div>/);
});

test("a thread in a table sits before the table, and the cut keeps every thread and the banner", () => {
  const table = "# T\n\n| a | b |\n|---|---|\n| 1 | 2 |\n";
  assert.match(specAppHtml("t.md", table, [thread(1, 2, "In a cell")]), /In a cell.*?<\/aside><div class="table-wrap"><table>/s);

  const huge = `# Huge\n\n${"A paragraph of words.\n\n".repeat(20_000)}- [x] Approved by Neil\n`;
  const many = Array.from({ length: 400 }, (_, i) => thread(i + 1, i % 50, `Thread ${i + 1} ${"x".repeat(200)}`));
  const big = [thread(401, 1, "y".repeat(300_000)), ...many];
  const page = specAppHtml("huge.md", huge, big);
  assert.ok(Buffer.byteLength(page) < MAX_APP_BYTES);
  assert.match(page, /401 unresolved threads/);
  assert.match(page, /☑ Approved by Neil · line 40003/);
  assert.match(page, /long messages are shortened/);
  assert.match(page, /Thread 400 /);
  assert.ok(page.split("A paragraph of words.").length > 2, "some of the spec is still shown");
});
