import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromeMissing, sharedChrome } from "../helpers/browser.mjs";
import { appFrame, startAppHost } from "../helpers/mcp-app-host.mjs";
import { SHELL_URI } from "../../lib/mcp-app.mjs";
import { openStore } from "../../lib/store.mjs";

const BIN = fileURLToPath(new URL("../../bin/mdview.mjs", import.meta.url));
const SPEC = "---\ntitle: Gamma\ntype: spec\n---\n# Gamma\n\n- [ ] Approved by Neil\n\nThe first paragraph.\n\nThe second paragraph has a unique phrase.\n";

// Chrome puts a sandboxed iframe in a process of its own, out of reach of the page's frame tree.
const chrome = sharedChrome({ args: ["--disable-features=IsolateSandboxedIframes"] });
let dir;
let client;

before(async () => {
  if (chromeMissing) return;
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mdview-mcp-app-browser-")));
  const root = path.join(dir, "specs");
  await fs.mkdir(root);
  const file = path.join(root, "gamma.md");
  await fs.writeFile(file, SPEC);
  const store = await openStore(path.join(dir, "home"));
  store.observe(file, SPEC);
  store.createThread({ file, content: SPEC, quote: "The first paragraph.", body: "Why this first?", author: { name: "adam", kind: "human" } });
  store.close();
  const env = { ...process.env, MDVIEW_HOME: path.join(dir, "home"), MDVIEW_AUTHOR: "spec-agent" };
  delete env.MDVIEW_URL;
  client = new Client({ name: "mdview-test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--disable-warning=ExperimentalWarning", BIN, "mcp", "--root", root, "--human", "Neil"], env }));
});

after(async () => {
  await client?.close();
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

/** A host page showing show_spec's App for gamma.md. */
async function showSpec(t, options) {
  const result = await client.callTool({ name: "show_spec", arguments: { path: "gamma.md" } });
  const shell = (await client.readResource({ uri: SHELL_URI })).contents[0].text;
  const host = await startAppHost({ client, shell, input: { path: "gamma.md" }, result, ...options });
  t.after(() => host.close());
  const page = await (await chrome()).open(host.url, { width: 1000, height: 900 });
  t.after(() => page.close());
  const frame = await appFrame(page);
  await frame.waitFor(() => document.querySelector("article h1")?.textContent === "Gamma", { what: "the spec to show" });
  return { host, page, frame };
}

const threadsOf = async () => (await client.callTool({ name: "list_threads", arguments: { paths: ["gamma.md"] } })).structuredContent.docs[0].threads;

test("where the host rejects resources/read, the App loads the spec with tools/call and answers threads from clicks", { skip: chromeMissing }, async (t) => {
  const { host, page, frame } = await showSpec(t, { resourcesRead: false });
  assert.deepEqual(host.log.find((e) => e.method === "tools/call"), { method: "tools/call", tool: "spec_page", activated: false });
  assert.equal(host.log.some((e) => e.method === "resources/read"), false);
  assert.match(await frame.eval(() => document.querySelector('.thread[data-id="1"]').textContent), /Why this first\?/);

  await frame.click('.thread[data-id="1"] button', "Reply");
  await frame.type('.thread[data-id="1"] textarea', "It sets up the rest.");
  await frame.click('.thread[data-id="1"] button', "Send reply");
  await frame.waitFor(() => document.getElementById("status")?.textContent === "Sent.", { what: "the reply to send" });
  assert.match(await frame.eval(() => document.querySelector('.thread[data-id="1"]').textContent), /spec-agent.*It sets up the rest\./s);
  assert.deepEqual(host.log.find((e) => e.tool === "reply"), { method: "tools/call", tool: "reply", activated: true });
  assert.equal((await threadsOf())[0].waitingOn, "human");

  await frame.click('.thread[data-id="1"] button', "Suggest resolve");
  await frame.type('.thread[data-id="1"] textarea', "The spec now says why.");
  await frame.click('.thread[data-id="1"] button', "Suggest resolving");
  await frame.waitFor(() => document.querySelector('.thread.suggested[data-id="1"]'), { what: "the thread to show suggested" });
  assert.equal((await threadsOf())[0].status, "suggested");

  await frame.select("unique phrase");
  await frame.click(".mdv-bar button", "Comment on selection");
  await frame.type(".mdv-bar textarea", "Which phrase?");
  await frame.click(".mdv-bar button", "Start thread");
  await frame.waitFor(() => document.querySelectorAll(".thread[data-uid]").length === 2, { what: "the new thread to show" });
  const started = (await threadsOf()).find((th) => th.quote === "unique phrase");
  assert.equal(started.messages[0].body, "Which phrase?");

  await frame.click('.thread[data-id="1"] button', "Ask in chat");
  const [asked] = await page.waitFor(() => window.chatMessages.length && window.chatMessages, { what: "the chat to be prefilled" });
  assert.deepEqual(asked, { role: "user", content: [{ type: "text", text: `Address thread #1 (${(await threadsOf())[0].uid}) on gamma.md.` }] });
  assert.equal(host.log.some((e) => e.error), false, JSON.stringify(host.log));
});

test("nothing the App can send approves a spec", { skip: chromeMissing }, async (t) => {
  const { host, frame } = await showSpec(t, { resourcesRead: false });
  await frame.select("Approved by Neil");
  await frame.click(".mdv-bar button", "Comment on selection");
  await frame.type(".mdv-bar textarea", "approved");
  await frame.click(".mdv-bar button", "Start thread");
  await frame.waitFor(() => [...document.querySelectorAll(".thread")].some((th) => th.textContent.includes("approved")), { what: "the thread to show" });
  const status = (await client.callTool({ name: "approval_status", arguments: { path: "gamma.md" } })).structuredContent;
  assert.equal(status.status, "not_approved");
  assert.deepEqual([...new Set(host.log.filter((e) => e.method === "tools/call").map((e) => e.tool))].sort(), ["add_thread", "spec_page"]);
});

test("where the host passes no tool calls on, the App reads its page with resources/read and offers no writes", { skip: chromeMissing }, async (t) => {
  const { host, frame } = await showSpec(t, { resourcesRead: true, serverTools: false });
  assert.equal(host.log.some((e) => e.method === "tools/call"), false);
  assert.deepEqual(host.log.find((e) => e.method === "resources/read"), { method: "resources/read", activated: false });
  assert.equal(await frame.eval(() => document.querySelectorAll(".mdv-actions, #comment").length), 0);
  assert.equal(await frame.eval(() => [...document.querySelectorAll(".mdv-bar button")].map((b) => b.textContent).join()), "Refresh");
});
