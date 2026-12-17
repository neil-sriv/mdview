import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openStore } from "../lib/store.mjs";

const BIN = fileURLToPath(new URL("../bin/mdview.mjs", import.meta.url));

let dir;
let home;
let client;

before(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mdview-mcp-ro-")));
  home = path.join(dir, "home");
  await fs.mkdir(path.join(dir, "specs"));
  await fs.writeFile(path.join(dir, "specs", "a.md"), "# A\n\nThe design.\n");
  (await openStore(home)).close();
  // What a sandbox that leaves the store outside the chat's workspace looks like to SQLite.
  for (const name of await fs.readdir(home)) await fs.chmod(path.join(home, name), 0o444);

  const env = { ...process.env, MDVIEW_HOME: home, MDVIEW_AUTHOR: "spec-agent" };
  delete env.MDVIEW_URL;
  client = new Client({ name: "mdview-test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--disable-warning=ExperimentalWarning", BIN, "mcp", "--root", path.join(dir, "specs")], env }));
});

after(async () => {
  await client?.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test("a store the server can't write says why, instead of a bare SQLite error", async () => {
  const added = await client.callTool({ name: "add_thread", arguments: { path: "a.md", quote: "The design.", message: "Why?" } });
  assert.equal(added.isError, true);
  assert.match(added.content[0].text, /The comment store in .*home is read-only to this server \(.*\)\. A sandboxed client may let it write only inside the chat's workspace/);
});
