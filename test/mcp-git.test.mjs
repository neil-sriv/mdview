import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { backgroundSync, runSync } from "../lib/mcp-git.mjs";
import { openStore } from "../lib/store.mjs";

const BIN = fileURLToPath(new URL("../bin/mdview.mjs", import.meta.url));
const SPEC = "---\ntype: spec\ntitle: Kites\nowners:\n  - {kind: project, id: proj-1}\n---\n\n# Kites\n\nThe design.\n";

// Prints its steps on stderr and one JSON result, rejecting a change while a `reject` file exists.
const FAKE_SYNC = `
import fs from "node:fs";
const dir = process.argv[2];
fs.appendFileSync(dir + "/syncs", "x");
for (const step of ["pull", "merge", "push"]) console.error(step);
const rejected = fs.existsSync(dir + "/reject") ? [{ thread: "t1", why: "agent resolve" }] : [];
console.log("some log line");
console.log(JSON.stringify({ pulled: 1, pushed: 1, rejected }));
`;

let dir;
let vault;
let client;
let answer = "accept";
let silent;

const git = (...args) => execFileSync("git", args, { cwd: vault, encoding: "utf8" }).trim();
const syncs = async () => (await fs.readFile(path.join(dir, "syncs"), "utf8").catch(() => "")).length;
const call = (name, args, options) => client.callTool({ name, arguments: args }, undefined, options);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${check}`);
    await sleep(25);
  }
}

before(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mdview-mcp-git-")));
  vault = path.join(dir, "vault");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", path.join(dir, "remote.git")]);
  execFileSync("git", ["init", "-q", "-b", "main", vault]);
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.test");
  await fs.mkdir(path.join(vault, "specs", "kites"), { recursive: true });
  await fs.mkdir(path.join(vault, "specs", "lone"), { recursive: true });
  await fs.writeFile(path.join(vault, "specs", "kites", "kites.md"), SPEC);
  await fs.writeFile(path.join(vault, "specs", "lone", "lone.md"), SPEC.replace("proj-1", "proj-2"));
  await fs.writeFile(path.join(vault, "other.md"), "# Other\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  git("remote", "add", "origin", path.join(dir, "remote.git"));
  git("push", "-q", "-u", "origin", "main");
  await fs.writeFile(path.join(dir, "fake-sync.mjs"), FAKE_SYNC);

  const home = path.join(dir, "home");
  const store = await openStore(home);
  const file = path.join(vault, "specs", "kites", "kites.md");
  store.observe(file, SPEC);
  store.createThread({ file, content: SPEC, quote: "The design.", body: "Why?", author: { name: "neil", kind: "human" } });
  store.close();

  const env = { ...process.env, MDVIEW_HOME: home, MDVIEW_AUTHOR: "spec-agent" };
  delete env.MDVIEW_URL;
  const args = ["mcp", "--root", path.join(vault, "specs"), "--owner", "proj-1", "--sync", `node ${path.join(dir, "fake-sync.mjs")} ${dir}`];
  client = new Client({ name: "mdview-test", version: "0" }, { capabilities: { elicitation: {} } });
  client.setRequestHandler(ElicitRequestSchema, async () => (answer === "accept" ? { action: "accept", content: { confirm: true } } : { action: answer }));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--disable-warning=ExperimentalWarning", BIN, ...args], env }));
  // A client that can't show a prompt, like one that declares no elicitation.
  silent = new Client({ name: "mdview-test-silent", version: "0" });
  await silent.connect(new StdioClientTransport({ command: process.execPath, args: ["--disable-warning=ExperimentalWarning", BIN, ...args], env }));
});

after(async () => {
  await silent?.close();
  await client?.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test("sync returns the command's JSON with progress, and fails on rejections", async () => {
  const steps = [];
  const ok = await call("sync", {}, { onprogress: (p) => steps.push(p.message) });
  assert.deepEqual(ok.structuredContent, { pulled: 1, pushed: 1, rejected: [] });
  assert.deepEqual(steps, ["pull", "merge", "push"]);

  await fs.writeFile(path.join(dir, "reject"), "");
  const refused = await call("sync", {});
  await fs.rm(path.join(dir, "reject"));
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /rejected 1 change/);
});

test("a sync that runs too long, or is cancelled, is stopped", async () => {
  const started = Date.now();
  await assert.rejects(runSync("sleep 30", { timeoutMs: 200 }), /was stopped/);
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 100);
  await assert.rejects(runSync("sleep 30", { signal: abort.signal }), /cancelled/);
  assert.ok(Date.now() - started < 5000);
});

test("reads and writes start a sync without waiting for it", async () => {
  const before = await syncs();
  const listed = (await call("list_threads", {})).structuredContent;
  await until(async () => (await syncs()) === before + 1);
  await call("reply", { thread: listed.docs[0].threads[0].uid, message: "Because." });
  await until(async () => (await syncs()) === before + 2);
});

test("a slow sync never holds up a tool call, and its failure shows on the next one", async () => {
  const home = path.join(dir, "home");
  const env = { ...process.env, MDVIEW_HOME: home, MDVIEW_AUTHOR: "spec-agent" };
  delete env.MDVIEW_URL;
  const failing = path.join(dir, "slow-fails");
  const slowSync = `sleep 2; if [ -e ${failing} ]; then echo '{"ok":false,"error":{"message":"the remote refused the push"}}'; exit 1; fi; node ${path.join(dir, "fake-sync.mjs")} ${dir}`;
  const slow = new Client({ name: "mdview-test-slow", version: "0" });
  await slow.connect(new StdioClientTransport({ command: process.execPath, args: ["--disable-warning=ExperimentalWarning", BIN, "mcp", "--root", path.join(vault, "specs"), "--owner", "proj-1", "--sync", slowSync], env }));
  try {
    await fs.writeFile(failing, "");
    const started = Date.now();
    const listed = await slow.callTool({ name: "list_threads", arguments: {} });
    const again = await slow.callTool({ name: "list_threads", arguments: {} });
    assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
    assert.equal(listed.structuredContent.syncError, undefined);
    assert.equal(again.structuredContent.syncError, undefined);

    // The sync tool joins the run under way and waits a few seconds at most for it.
    const synced = await slow.callTool({ name: "sync", arguments: {} });
    await fs.rm(failing);
    assert.equal(synced.isError, true);
    assert.match(synced.content[0].text, /the remote refused the push/);
    const next = await slow.callTool({ name: "list_threads", arguments: {} });
    assert.equal(next.structuredContent.syncError, "sync exited 1: the remote refused the push");
  } finally {
    await slow.close();
  }
});

test("a background sync runs one at a time, runs again for calls made meanwhile, and retries a busy lock", async () => {
  let runs = 0;
  let busy = 1;
  const run = async () => {
    runs += 1;
    await sleep(50);
    if (busy-- > 0) throw Object.assign(new Error("sync exited 5: another sync (pid 9) holds the lock"), { exitCode: 5 });
    return { pulled: runs };
  };
  const syncer = backgroundSync("unused", { run, retryMs: 100 });
  const first = syncer.start();
  syncer.start();
  syncer.start();
  assert.equal(syncer.status().running, true);
  assert.deepEqual([(await first).ok, (await first).busy], [false, true]);
  await until(() => runs === 2 && !syncer.status().running);
  assert.deepEqual(syncer.status().last.result, { pulled: 2 });
  await sleep(200);
  assert.equal(runs, 2);
  syncer.stop();

  busy = 1;
  runs = 0;
  const retrying = backgroundSync("unused", { run, retryMs: 100 });
  await retrying.start();
  await until(() => runs === 2 && retrying.status().last.ok);
});

test("a failing sync's error carries the reason it printed on stdout", async () => {
  const error = await runSync(`echo '{"ok":false,"error":{"type":"Refusal","message":"another sync (pid 9) holds the lock","exit_code":5}}'; exit 5`).catch((e) => e);
  assert.equal(error.message, "sync exited 5: another sync (pid 9) holds the lock");
  assert.equal(error.exitCode, 5);
  await assert.rejects(runSync("echo 'plain words'; exit 2"), /sync exited 2: plain words/);
});

test("commit_spec refuses a staged file outside the spec's folder, and a spec it doesn't own", async () => {
  await fs.appendFile(path.join(vault, "specs", "kites", "kites.md"), "\nChanged.\n");
  await fs.appendFile(path.join(vault, "other.md"), "staged\n");
  git("add", "other.md");
  const refused = await call("commit_spec", { path: "kites/kites.md", message: "update" });
  git("reset", "-q", "other.md");
  git("checkout", "--", "other.md", "specs/kites/kites.md");
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /outside specs\/kites\/ are staged: other\.md/);

  const lone = path.join(vault, "specs", "lone", "lone.md");
  await fs.writeFile(lone, SPEC);
  const notOwned = await call("commit_spec", { path: "lone/lone.md", message: "update" });
  git("checkout", "--", "specs/lone/lone.md");
  assert.match(notOwned.content[0].text, /not owned by proj-1/);
});

test("commit_spec refuses while the branch has unpushed commits", async () => {
  await fs.appendFile(path.join(vault, "specs", "kites", "kites.md"), "\nUnpushed.\n");
  git("commit", "-q", "--allow-empty", "-m", "local only");
  const refused = await call("commit_spec", { path: "kites/kites.md", message: "update" });
  git("reset", "-q", "--soft", "HEAD~1");
  git("checkout", "--", "specs/kites/kites.md");
  assert.match(refused.content[0].text, /commits that aren't pushed/);
});

test("commit_spec stops at a declined confirmation, and at a failing pre-commit hook", async () => {
  const head = git("rev-parse", "HEAD");
  await fs.appendFile(path.join(vault, "specs", "kites", "kites.md"), "\nA new line.\n");
  answer = "decline";
  const declined = (await call("commit_spec", { path: "kites/kites.md", message: "update" })).structuredContent;
  answer = "accept";
  assert.deepEqual([declined.committed, declined.reason], [false, "needs confirmation"]);
  assert.match(declined.detail, /answered decline .* confirm: "kites\/kites\.md"/);
  assert.equal(git("diff", "--cached", "--name-only"), "");

  const hook = path.join(vault, ".git", "hooks", "pre-commit");
  // A git with no init template makes no hooks folder.
  await fs.mkdir(path.dirname(hook), { recursive: true });
  await fs.writeFile(hook, "#!/bin/sh\necho 'hook says no' >&2\nexit 1\n", { mode: 0o755 });
  const failed = await call("commit_spec", { path: "kites/kites.md", message: "update" });
  await fs.rm(hook);
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /hook says no/);
  assert.equal(git("rev-parse", "HEAD"), head);
  assert.equal(git("diff", "--cached", "--name-only"), "");

  await fs.appendFile(path.join(vault, "other.md"), "sneaked in\n");
  await fs.writeFile(hook, "#!/bin/sh\ngit add other.md\n", { mode: 0o755 });
  const strayed = await call("commit_spec", { path: "kites/kites.md", message: "update" });
  await fs.rm(hook);
  git("checkout", "--", "other.md");
  assert.match(strayed.content[0].text, /outside the spec's folder, so it was undone: other\.md/);
  assert.equal(git("rev-parse", "HEAD"), head);
  assert.equal(git("diff", "--cached", "--name-only"), "");
});

test("a client that can't prompt commits only with confirm naming an approved spec", async () => {
  const kites = path.join(vault, "specs", "kites", "kites.md");
  const head = git("rev-parse", "HEAD");
  const silentCall = (args) => silent.callTool({ name: "commit_spec", arguments: { path: "kites/kites.md", message: "approved spec", ...args } });
  const asked = (await silentCall({})).structuredContent;
  assert.deepEqual([asked.committed, asked.reason], [false, "needs confirmation"]);
  assert.match(asked.detail, /can't ask the human .* confirm: "kites\/kites\.md"/);
  assert.match((await silentCall({ confirm: "lone/lone.md" })).content[0].text, /confirm must name the spec being committed, kites\/kites\.md/);
  assert.match((await silentCall({ confirm: "kites/kites.md" })).content[0].text, /only an approved spec, and approval_status says no_approved_line/);
  assert.equal(git("rev-parse", "HEAD"), head);

  await fs.appendFile(kites, "\n- [x] Approved by Neil, 2026-12-17\n");
  const done = (await silentCall({ confirm: "./kites/kites.md" })).structuredContent;
  assert.deepEqual([done.committed, done.pushed, done.files], [true, true, ["specs/kites/kites.md"]]);
  assert.equal(git("rev-parse", "origin/main"), done.sha);
});

test("a folder an auto-backup already committed is reported, not committed again", async () => {
  await fs.appendFile(path.join(vault, "specs", "kites", "kites.md"), "\nBacked up.\n");
  git("commit", "-q", "-m", "vault backup: 2026-12-17 11:21:46", "--", "specs/kites/kites.md");
  const head = git("rev-parse", "HEAD");
  const local = (await call("commit_spec", { path: "kites/kites.md", message: "update" })).structuredContent;
  assert.deepEqual(local, { committed: false, reason: "already committed", sha: head, subject: "vault backup: 2026-12-17 11:21:46", pushed: false });
  git("push", "-q");
  const pushed = (await call("commit_spec", { path: "kites/kites.md", message: "update" })).structuredContent;
  assert.deepEqual([pushed.reason, pushed.sha, pushed.pushed], ["already committed", head, true]);
  assert.equal(git("rev-parse", "HEAD"), head);
});

test("commit_spec commits only the spec's folder and pushes it", async () => {
  await fs.appendFile(path.join(vault, "specs", "kites", "kites.md"), "\nAnswered.\n");
  await fs.appendFile(path.join(vault, "other.md"), "left alone\n");
  await fs.mkdir(path.join(vault, "specs", "kites", "tails"));
  await fs.writeFile(path.join(vault, "specs", "kites", "tails", "tails.md"), SPEC);
  const done = (await call("commit_spec", { path: "kites/kites.md", message: "answer Neil's thread" })).structuredContent;
  assert.equal(done.committed, true);
  assert.deepEqual(done.files, ["specs/kites/kites.md"]);
  assert.equal(git("log", "-1", "--format=%s"), "spec-agent: answer Neil's thread");
  assert.equal(git("rev-parse", "origin/main"), done.sha);
  assert.equal(git("status", "--porcelain", "--untracked-files=all"), "M other.md\n?? specs/kites/tails/tails.md");
});

test("commit_spec leaves a commit unpushed, with no rebase left open, when the pull conflicts", async () => {
  const theirs = path.join(dir, "theirs");
  execFileSync("git", ["clone", "-q", path.join(dir, "remote.git"), theirs]);
  const other = (...args) => execFileSync("git", args, { cwd: theirs, encoding: "utf8" });
  await fs.writeFile(path.join(theirs, "specs", "kites", "kites.md"), SPEC.replace("The design.", "Their design."));
  other("-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qam", "theirs");
  other("push", "-q");
  await fs.writeFile(path.join(vault, "specs", "kites", "kites.md"), SPEC.replace("The design.", "Our design."));
  const failed = await call("commit_spec", { path: "kites/kites.md", message: "ours" });
  assert.match(failed.content[0].text, /locally, but it isn't pushed: the pull failed, so the rebase was undone/);
  assert.equal(git("log", "-1", "--format=%s"), "spec-agent: ours");
  await assert.rejects(fs.access(path.join(vault, git("rev-parse", "--git-path", "rebase-merge"))));
});
