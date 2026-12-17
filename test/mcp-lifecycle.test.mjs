import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../bin/mdview.mjs", import.meta.url));
const NODE_ARGS = ["--disable-warning=ExperimentalWarning", BIN, "mcp"];
const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mdview-test", version: "0" } } };

let dir;
let env;

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function gone(pid, ms) {
  const deadline = Date.now() + ms;
  while (alive(pid)) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

before(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mdview-mcp-life-")));
  await fs.mkdir(path.join(dir, "specs"));
  await fs.writeFile(path.join(dir, "specs", "a.md"), "# A\n\nText.\n");
  env = { ...process.env, MDVIEW_HOME: path.join(dir, "home") };
  delete env.MDVIEW_URL;
});

after(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

test("the server exits when stdin closes, even during a wait_for_threads", async () => {
  const child = spawn(process.execPath, [...NODE_ARGS, "--root", path.join(dir, "specs")], { env, stdio: ["pipe", "pipe", "inherit"] });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const initialized = new Promise((resolve) => child.stdout.once("data", (chunk) => resolve(String(chunk))));
  child.stdin.write(`${JSON.stringify(INIT)}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "wait_for_threads", arguments: { timeout_seconds: 50 } } })}\n`);
  try {
    assert.match(await initialized, /"id":1/);
    await new Promise((resolve) => setTimeout(resolve, 300));
  } finally {
    child.stdin.end();
  }
  const started = Date.now();
  assert.equal(await exited, 0);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});

test("the server exits when the wrapper that started it dies but leaves stdin open", async () => {
  const fifo = path.join(dir, "stdin");
  execFileSync("mkfifo", [fifo]);
  // Opened read-write so neither end blocks; this holds stdin open the way a client that outlives the wrapper does.
  const held = await fs.open(fifo, constants.O_RDWR);
  const quoted = [process.execPath, ...NODE_ARGS, "--root", path.join(dir, "specs")].map((arg) => `'${arg}'`).join(" ");
  const wrapper = spawn("/bin/sh", ["-c", `${quoted} < '${fifo}' > /dev/null & echo $!; sleep 1`], { env, stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  wrapper.stdout.on("data", (chunk) => (out += chunk));
  await held.write(`${JSON.stringify(INIT)}\n`);
  await new Promise((resolve) => wrapper.once("exit", resolve));
  const server = Number(out.trim());
  try {
    assert.ok(server > 0 && alive(server), "the server is running once the wrapper is gone");
    assert.equal(await gone(server, 6000), true, "the reparented server exits");
  } finally {
    if (alive(server)) process.kill(server, "SIGKILL");
    await held.close();
  }
});
