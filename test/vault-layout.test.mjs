import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pullVault } from "../lib/backup.mjs";
import { runStore } from "../lib/store-cli.mjs";
import { listVaultSpecs, rekeyDocument, sha256Bytes, specKeyFromVaultPath, vaultFileForSpec } from "../lib/transfer.mjs";
import { DEFAULT_VAULT_LAYOUT, isKeyLayout, splitVaultPath, vaultLayout, VaultLayoutError, vaultPathForKey } from "../lib/vault-layout.mjs";
import { notifyPayload, withOutbox } from "../worker/outbox.js";

const NESTED = "projects/{project}/specs";

test("a layout is a relative path with one {project} segment, and unset is the key itself", () => {
  assert.equal(DEFAULT_VAULT_LAYOUT, "{project}");
  for (const unset of [undefined, null, "", "  "]) assert.ok(isKeyLayout(vaultLayout(unset)));
  assert.deepEqual(vaultLayout(`./${NESTED}/`), { text: NESTED, before: ["projects"], after: ["specs"] });
  for (const bad of ["projects/specs", "/{project}", "{project}/{project}", "a/../{project}", "a//{project}", "x{project}", "{other}/{project}"]) {
    assert.throws(() => vaultLayout(bad), VaultLayoutError, bad);
  }
});

test("a key maps to its vault path and back", () => {
  const nested = vaultLayout(NESTED);
  const flat = vaultLayout();
  assert.equal(vaultPathForKey(nested, "handbook/archive/plan.md"), "projects/handbook/specs/archive/plan.md");
  assert.equal(vaultPathForKey(nested, "handbook"), "projects/handbook/specs");
  assert.equal(vaultPathForKey(flat, "handbook/plan.md"), "handbook/plan.md");
  assert.deepEqual(splitVaultPath(nested, "projects/handbook/specs/plan.md"), { project: "handbook", rest: "plan.md" });
  assert.equal(splitVaultPath(nested, "handbook/plan.md"), null);
  assert.equal(splitVaultPath(nested, "/srv/projects/handbook/specs/plan.md"), null);
  assert.deepEqual(splitVaultPath(nested, "/srv/projects/handbook/specs/plan.md", { anywhere: true }), { project: "handbook", rest: "plan.md" });
  assert.deepEqual(splitVaultPath(flat, "handbook/plan.md"), { project: "handbook", rest: "plan.md" });
  assert.equal(splitVaultPath(flat, "/srv/handbook/plan.md", { anywhere: true }), null);
  assert.equal(specKeyFromVaultPath("handbook/archive/plan.md"), "handbook/archive/plan.md");
  assert.equal(specKeyFromVaultPath("projects/handbook/specs/plan.md"), null);
  assert.equal(specKeyFromVaultPath("projects/handbook/specs/plan.md", nested), "handbook/plan.md");
});

test("with the default layout a vault holds <project>/<file>.md", async () => {
  const vault = await fs.mkdtemp(path.join(os.tmpdir(), "mdview-layout-"));
  await fs.mkdir(path.join(vault, "handbook", "archive"), { recursive: true });
  await fs.writeFile(path.join(vault, "handbook", "plan.md"), "Plan.\n");
  await fs.writeFile(path.join(vault, "handbook", "archive", "old.md"), "Old.\n");
  await fs.writeFile(path.join(vault, "readme.md"), "Not a project.\n");

  const found = listVaultSpecs(vault);
  assert.deepEqual(found.specs.map((spec) => spec.key), ["handbook/archive/old.md", "handbook/plan.md"]);
  assert.deepEqual(found.skipped, []);
  assert.equal(vaultFileForSpec(vault, "handbook/plan.md"), path.join(vault, "handbook", "plan.md"));
  assert.equal(rekeyDocument(path.join(vault, "handbook", "plan.md"), vault), "handbook/plan.md");
  assert.equal(rekeyDocument(path.join(vault, "handbook", "old.md"), vault), "handbook/archive/old.md");
});

test("the backup loop writes to the layout it is given", async () => {
  const text = "From the Worker.\n";
  const fetchImpl = async (url) => {
    const { pathname } = new URL(url);
    if (pathname === "/api/specs") {
      const spec = { key: "handbook/note.md", sha256: sha256Bytes(Buffer.from(text)), size: text.length, updatedAt: "2026-11-25T00:00:00.000Z" };
      return new Response(JSON.stringify({ specs: [spec] }), { headers: { "content-type": "application/json" } });
    }
    return new Response(text);
  };
  for (const [layout, rel] of [[undefined, "handbook/note.md"], [NESTED, "projects/handbook/specs/note.md"]]) {
    const vault = await fs.mkdtemp(path.join(os.tmpdir(), "mdview-layout-backup-"));
    const env = { MDVIEW_URL: "http://worker.test/", MDVIEW_VAULT: vault, MDVIEW_BACKUP_STATE: path.join(vault, ".state.json") };
    if (layout) env.MDVIEW_VAULT_LAYOUT = layout;
    const result = await pullVault({ env, fetchImpl, log: () => {} });
    assert.deepEqual(result.written, ["handbook/note.md"]);
    assert.equal(await fs.readFile(path.join(vault, ...rel.split("/")), "utf8"), text);
  }
});

test("a bad MDVIEW_VAULT_LAYOUT stops a store command with a message", async () => {
  const vault = await fs.mkdtemp(path.join(os.tmpdir(), "mdview-layout-bad-"));
  let err = "";
  const status = await runStore(["restore", path.join(vault, "missing.json"), "--vault", vault], {
    env: { ...process.env, MDVIEW_HOME: path.join(vault, "home"), MDVIEW_VAULT_LAYOUT: "projects/specs" },
    out: { write() {} },
    err: { write: (chunk) => (err += chunk) },
  });
  assert.equal(status, 1);
  assert.match(err, /MDVIEW_VAULT_LAYOUT: .*one \{project\} segment/);
});

test("the comment webhook's vaultPath follows VAULT_LAYOUT", () => {
  const base = { key: "handbook/plan.md", threadId: 1, messageId: 2, body: "Hi", quote: "", publicHost: "mdview.example.com", at: "2026-11-25T00:00:00.000Z" };
  assert.equal(notifyPayload(base).threads[0].vaultPath, "handbook/plan.md");
  assert.equal(notifyPayload({ ...base, vaultLayout: NESTED }).threads[0].vaultPath, "projects/handbook/specs/plan.md");
  assert.throws(() => withOutbox({ kind: "test" }, { publicHost: "mdview.example.com", vaultLayout: "specs" }), VaultLayoutError);
});
