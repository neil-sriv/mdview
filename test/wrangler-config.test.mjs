import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "../worker/wrangler.jsonc");

// Workers Builds runs `wrangler deploy` with no --var flags. A `vars` entry is
// uploaded as a plain-text binding and replaces the live value of that name.
// `keep_vars` only retains names this file does not define.
test("wrangler.jsonc keeps live Worker vars and defines none", () => {
  const text = fs.readFileSync(file, "utf8");
  const config = JSON.parse(stripJsonc(text));
  assert.equal(config.keep_vars, true);
  assert.equal(Object.hasOwn(config, "vars"), false);
  assert.doesNotMatch(text, /@/);
  assert.doesNotMatch(text, /example\.com/);
});

function stripJsonc(text) {
  let out = "";
  let i = 0;
  let string = false;
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (string) {
      out += c;
      if (c === "\\") {
        out += n ?? "";
        i += 2;
        continue;
      }
      if (c === '"') string = false;
      i++;
      continue;
    }
    if (c === '"') {
      string = true;
      out += c;
      i++;
      continue;
    }
    if (c === "/" && n === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && n === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}
