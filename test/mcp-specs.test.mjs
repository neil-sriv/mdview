import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { frontMatterFields, isLiteralApproved } from "../lib/mcp-specs.mjs";
import { openStore } from "../lib/store.mjs";

const BIN = fileURLToPath(new URL("../bin/mdview.mjs", import.meta.url));
const NEIL = { name: "neil", kind: "human" };
const EVE = { name: "eve", kind: "human" };
const AGENT = { name: "spec-agent", kind: "agent" };

const spec = (title, owner = "proj-1") =>
  `---\ntype: spec\ntitle: "${title}"\nstatus: draft\nowners:\n  - {kind: project, id: ${owner}, name: "Demo, one"}\n---\n\n# ${title}\n\n- [ ] Approved by Neil\n\nThe design paragraph.\n`;

// Each spec gets the threads its approval case needs: [quote, author, body].
const CASES = {
  "none/none.md": [],
  "plain/plain.md": [["Approved by Neil", NEIL, "approved"]],
  "bang/bang.md": [["Approved by Neil", NEIL, "  Approved! "]],
  "please/please.md": [["Approved by Neil", NEIL, "please build this spec"]],
  "agent/agent.md": [["Approved by Neil", AGENT, "approved"]],
  "elsewhere/elsewhere.md": [["The design paragraph.", NEIL, "approved"]],
  "eve/eve.md": [["Approved by Neil", EVE, "approved"]],
  "ticked/ticked.md": [["Approved by Neil", NEIL, "Approved."]],
  "fenced/fenced.md": [["Approved by Neil", NEIL, "approved"]],
  "gone/gone.md": [["Approved by Neil", NEIL, "approved"]],
  "rewritten/rewritten.md": [
    ["Approved by Neil", NEIL, "approved"],
    ["The design paragraph.", AGENT, "Is this paragraph final?"],
  ],
  "tickonly/tickonly.md": [],
  "unticked/unticked.md": [["Approved by Neil", NEIL, "approved"]],
};
// The fenced spec's only Approved line sits in a code block, which is not an Approved line.
const fenced = (text) => text.replace("- [ ] Approved by Neil", "```\n- [ ] Approved by Neil\n```");

let dir;
let root;
let client;

before(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mdview-mcp-specs-")));
  root = path.join(dir, "specs");
  const home = path.join(dir, "home");
  const store = await openStore(home);
  for (const [rel, threads] of Object.entries(CASES)) {
    const file = path.join(root, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const plain = spec(path.basename(rel, ".md"), rel === "none/none.md" ? "proj-2" : "proj-1");
    const content = rel === "fenced/fenced.md" ? fenced(plain) : plain;
    await fs.writeFile(file, content);
    store.observe(file, content);
    for (const [quote, author, body] of threads) store.createThread({ file, content, quote, body, author });
  }
  store.close();
  // Ticking the box after the approval changes the block, so its thread is outdated and still counts.
  const ticked = path.join(root, "ticked/ticked.md");
  await fs.writeFile(ticked, (await fs.readFile(ticked, "utf8")).replace("- [ ] Approved", "- [x] Approved"));
  // The owner rules tick the box as "- [x] Approved by Neil, <date>", which leaves the approving thread on an
  // older version; another thread goes stale when its paragraph is rewritten.
  const rewritten = path.join(root, "rewritten/rewritten.md");
  await fs.writeFile(
    rewritten,
    (await fs.readFile(rewritten, "utf8")).replace("- [ ] Approved by Neil", "- [x] Approved by Neil, 2026-12-17").replace("The design paragraph.", "A rewritten design."),
  );
  const tickonly = path.join(root, "tickonly/tickonly.md");
  await fs.writeFile(tickonly, (await fs.readFile(tickonly, "utf8")).replace("- [ ] Approved by Neil", "- [x] Approved by Neil, 2026-12-17"));
  // A scope change unticks the box; the approval from before it no longer counts.
  const unticked = path.join(root, "unticked/unticked.md");
  await fs.writeFile(unticked, (await fs.readFile(unticked, "utf8")).replace("- [ ] Approved by Neil", "- [ ] Approved by Neil, again after the scope change of 2026-12-18"));
  // Deleting the Approved line after the approval leaves no line to be approved on.
  const gone = path.join(root, "gone/gone.md");
  await fs.writeFile(gone, (await fs.readFile(gone, "utf8")).replace("- [ ] Approved by Neil\n\n", ""));
  await fs.writeFile(path.join(root, "notes.md"), "# Not a spec\n");
  await fs.mkdir(path.join(dir, "outside"));
  await fs.writeFile(path.join(dir, "outside", "secret.md"), spec("secret"));
  await fs.symlink(path.join(dir, "outside", "secret.md"), path.join(root, "link.md"));
  await fs.writeFile(path.join(dir, "rules.md"), "# Rules\n\nAnswer every thread.\n");

  const env = { ...process.env, MDVIEW_HOME: home, MDVIEW_AUTHOR: "spec-agent" };
  delete env.MDVIEW_URL;
  const args = ["mcp", "--root", root, "--owner", "proj-1", "--human", "neil", "--rules", path.join(dir, "rules.md")];
  client = new Client({ name: "mdview-test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--disable-warning=ExperimentalWarning", BIN, ...args], env }));
});

after(async () => {
  await client?.close();
  await fs.rm(dir, { recursive: true, force: true });
});

async function approval(rel) {
  return (await client.callTool({ name: "approval_status", arguments: { path: rel } })).structuredContent;
}

test("approval_status follows the literal-approved rule on the Approved line", async () => {
  assert.equal((await approval("none/none.md")).reason, "no_thread");
  assert.equal((await approval("plain/plain.md")).status, "approved");
  assert.equal((await approval("bang/bang.md")).status, "approved");
  assert.equal((await approval("ticked/ticked.md")).status, "approved");

  const build = await approval("please/please.md");
  assert.deepEqual([build.status, build.reason, build.said], ["not_approved", "not_literal", ["please build this spec"]]);
  const agent = await approval("agent/agent.md");
  assert.deepEqual([agent.status, agent.reason], ["not_approved", "not_literal"]);
  const eve = await approval("eve/eve.md");
  assert.deepEqual([eve.status, eve.reason, eve.detail], ["not_approved", "not_literal", "Nothing from neil is on the Approved line."]);
  assert.equal((await approval("fenced/fenced.md")).reason, "no_approved_line");
  assert.equal((await approval("gone/gone.md")).reason, "no_approved_line");
  const notSpec = await client.callTool({ name: "approval_status", arguments: { path: "notes.md" } });
  assert.deepEqual([notSpec.isError, notSpec.content[0].text], [true, "No spec notes.md under the root"]);

  const elsewhere = await approval("elsewhere/elsewhere.md");
  assert.deepEqual([elsewhere.status, elsewhere.reason], ["not_approved", "no_thread"]);
  assert.match(elsewhere.approvedElsewhere, /^[0-9a-f-]{36}$/);
  assert.match(elsewhere.detail, /away from the Approved line/);
});

test("a ticked Approved line approves, and threads on older versions don't block it", async () => {
  const rewritten = await approval("rewritten/rewritten.md");
  assert.deepEqual([rewritten.status, rewritten.reason, rewritten.by], ["approved", "ticked", "neil"]);
  assert.equal(rewritten.detail, 'The Approved line\'s box is ticked (line 11: "Approved by Neil, 2026-12-17").');
  assert.match(rewritten.thread, /^[0-9a-f-]{36}$/);
  const { docs } = (await client.callTool({ name: "list_threads", arguments: { paths: ["rewritten"], full: true } })).structuredContent;
  assert.deepEqual(docs[0].threads.map((t) => t.state), ["outdated", "outdated"]);

  const tickonly = await approval("tickonly/tickonly.md");
  assert.deepEqual([tickonly.status, tickonly.reason, tickonly.thread], ["approved", "ticked", undefined]);
  const unticked = await approval("unticked/unticked.md");
  assert.deepEqual([unticked.status, unticked.reason], ["not_approved", "no_thread"]);
});

test("list_specs lists specs only, with ownership by --owner", async () => {
  const { specs, truncated } = (await client.callTool({ name: "list_specs", arguments: {} })).structuredContent;
  assert.equal(truncated, false);
  assert.equal(specs.length, Object.keys(CASES).length);
  assert.ok(!specs.some((s) => s.path === "link.md"), "a symlink out of the root is not listed");
  assert.ok(!specs.some((s) => s.path === "notes.md"));
  const none = specs.find((s) => s.path === "none/none.md");
  assert.deepEqual(
    { title: none.title, status: none.status, owned: none.owned, owners: none.owners },
    { title: "none", status: "draft", owned: false, owners: [{ kind: "project", id: "proj-2", name: "Demo, one" }] },
  );
  assert.equal(specs.find((s) => s.path === "agent/agent.md").owned, true);
  assert.equal(specs.find((s) => s.path === "plain/plain.md").waitingOnAgent, 1);
});

test("a checkout elsewhere sees the same approvals and counts with --store-root", async () => {
  const elsewhere = path.join(dir, "elsewhere-checkout");
  await fs.cp(root, elsewhere, { recursive: true });
  const env = { ...process.env, MDVIEW_HOME: path.join(dir, "home"), MDVIEW_AUTHOR: "spec-agent" };
  delete env.MDVIEW_URL;
  const other = new Client({ name: "mdview-test", version: "0" });
  const args = ["mcp", "--root", elsewhere, "--store-root", root, "--human", "neil"];
  await other.connect(new StdioClientTransport({ command: process.execPath, args: ["--disable-warning=ExperimentalWarning", BIN, ...args], env }));
  try {
    const status = (await other.callTool({ name: "approval_status", arguments: { path: "plain/plain.md" } })).structuredContent;
    assert.equal(status.status, "approved");
    const { specs } = (await other.callTool({ name: "list_specs", arguments: {} })).structuredContent;
    assert.equal(specs.find((s) => s.path === "plain/plain.md").waitingOnAgent, 1);
  } finally {
    await other.close();
  }
});

test("completions return only spec paths under the root", async () => {
  const resource = await client.complete({ ref: { type: "ref/resource", uri: "spec://{+path}" }, argument: { name: "path", value: "pl" } });
  assert.deepEqual(resource.completion.values.sort(), ["plain/plain.md", "please/please.md"]);
  const prompt = await client.complete({ ref: { type: "ref/prompt", name: "answer_threads" }, argument: { name: "path", value: "../" } });
  assert.deepEqual(prompt.completion.values, []);
});

test("the rules resource and the two prompts", async () => {
  const rules = await client.readResource({ uri: "rules://spec-owner" });
  assert.match(rules.contents[0].text, /Answer every thread/);
  const { prompts } = await client.listPrompts();
  assert.deepEqual(prompts.map((p) => p.name).sort(), ["answer_threads", "start_spec"]);
  const answer = await client.getPrompt({ name: "answer_threads", arguments: { path: "plain/plain.md" } });
  assert.match(answer.messages[0].content.text, /rules:\/\/spec-owner.*plain\/plain\.md/);
  const start = await client.getPrompt({ name: "start_spec", arguments: { name: "kites" } });
  assert.match(start.messages[0].content.text, /kites\/kites\.md.*type: spec/);
  await assert.rejects(client.getPrompt({ name: "start_spec", arguments: { name: "../../x" } }), /kebab-case/);
  await assert.rejects(client.getPrompt({ name: "answer_threads", arguments: { path: "../outside/secret.md" } }), /outside the root/);
});

test("front matter fields and the literal match", () => {
  assert.deepEqual(frontMatterFields("---\ntitle: 'A: b'\nowners:\n  - me\n  - {id: x, name: \"y, z\"}\ntags: []\n---\n# A\n"), {
    title: "A: b",
    owners: ["me", { id: "x", name: "y, z" }],
    tags: [],
  });
  assert.deepEqual(
    frontMatterFields("---\ntype: spec # a spec\nowners: [proj-1, \"proj, 2\"]\nleads:\n  - kind: project\n    id: proj-3\ntitle: >\n  folded\n__proto__: x\n---\n"),
    { type: "spec", owners: ["proj-1", "proj, 2"], leads: [{ kind: "project", id: "proj-3" }] },
  );
  for (const yes of ["approved", "Approved.", " APPROVED! "]) assert.equal(isLiteralApproved(yes), true, yes);
  for (const no of ["approved?", "I approve", "approved, thanks", "not approved"]) assert.equal(isLiteralApproved(no), false, no);
});
