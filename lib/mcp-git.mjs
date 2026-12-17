/**
 * The two steps of `mdview mcp` that reach outside the store: running the
 * configured sync command, and committing one spec's folder. Neither skips
 * a hook, force-adds or force-pushes.
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** A sync or git step that failed or was refused, with a message for the agent. */
export class StepError extends Error {}

// No tool call waits on a sync, so this only stops one that hangs.
export const SYNC_TIMEOUT_MS = 300_000;
// The exit status that says another sync holds the store's lock: not a failure, just try later.
export const SYNC_BUSY_EXIT = 5;
const BUSY_RETRY_MS = 10_000;
// Only the end of the sync's stdout is kept: its result is the last JSON object there.
const MAX_SYNC_OUTPUT = 1024 * 1024;

/**
 * Runs the sync command through the shell. Each stderr line goes to
 * `onLine` as it arrives, and stdout's last JSON object is the result. A
 * non-empty `rejected` list fails the sync. The command's process group is
 * killed after `timeoutMs` or when `signal` aborts.
 */
export function runSync(command, { onLine = () => {}, signal, timeoutMs = SYNC_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, { shell: true, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let partial = "";
    let stopped = null;
    const stop = (why) => {
      stopped = why;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
    };
    const timer = setTimeout(() => stop(`sync took over ${timeoutMs / 1000} seconds and was stopped`), timeoutMs);
    const onAbort = () => stop("sync was cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk) => (out = (out + chunk).slice(-MAX_SYNC_OUTPUT)));
    child.stderr.on("data", (chunk) => {
      err = (err + chunk).slice(-MAX_SYNC_OUTPUT);
      const lines = (partial + chunk).split("\n");
      partial = lines.pop().slice(-MAX_SYNC_OUTPUT);
      for (const line of lines) if (line.trim()) onLine(line.trim());
    });
    child.on("error", (error) => reject(new StepError(`sync could not start: ${error.message}`)));
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (partial.trim()) onLine(partial.trim());
      if (stopped) return reject(new StepError(stopped));
      const json = out.trim().split("\n").reverse().map(parseOrNull).find((value) => value && typeof value === "object" && !Array.isArray(value));
      if (code !== 0) {
        // Commands like peanut-gitsql print their error as JSON on stdout and nothing on stderr.
        const said = json?.error?.message ?? (typeof json?.error === "string" ? json.error : null);
        const why = [said, err.trim().split("\n").slice(-5).join("\n")].filter(Boolean).join("\n") || out.trim().split("\n").slice(-5).join("\n");
        return reject(Object.assign(new StepError(`sync exited ${code}: ${why}`), { exitCode: code }));
      }
      if (!json) return reject(new StepError("sync printed no JSON result"));
      if (Array.isArray(json.rejected) && json.rejected.length) {
        return reject(new StepError(`sync rejected ${json.rejected.length} change(s): ${JSON.stringify(json.rejected)}`));
      }
      resolve(json);
    });
  });
}

/**
 * Runs `command` in the background, one run at a time. `start()` begins a
 * run, or asks the running one to be followed by another, and returns the
 * promise of the run under way; nobody has to wait on it. A run that finds
 * another sync holding the lock (exit 5) is retried later instead of
 * counting as a failure. `status()` says whether one is running and how the
 * last one ended.
 */
export function backgroundSync(command, { run = runSync, retryMs = BUSY_RETRY_MS } = {}) {
  let running = null;
  let again = false;
  let retry = null;
  let last = null;
  const listeners = new Set();
  const onLine = (line) => listeners.forEach((listener) => listener(line));
  function start() {
    if (running) {
      again = true;
      return running;
    }
    clearTimeout(retry);
    retry = null;
    const startedAt = new Date().toISOString();
    running = run(command, { onLine }).then(
      (result) => (last = { ok: true, startedAt, endedAt: new Date().toISOString(), result }),
      (error) => (last = { ok: false, busy: error.exitCode === SYNC_BUSY_EXIT, startedAt, endedAt: new Date().toISOString(), error: error.message }),
    );
    running.then(() => {
      running = null;
      if (again) {
        again = false;
        start();
      } else if (last.busy) {
        retry = setTimeout(start, retryMs);
        retry.unref();
      }
    });
    return running;
  }
  return {
    start,
    status: () => ({ running: Boolean(running), last }),
    listen(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    stop: () => clearTimeout(retry),
  };
}

function parseOrNull(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function git(cwd, args) {
  return new Promise((resolve) => {
    execFile("git", ["--literal-pathspecs", ...args], { cwd, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) =>
      resolve({ code: error ? (error.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }),
    );
  });
}

async function mustGit(cwd, args, what) {
  const res = await git(cwd, args);
  if (res.code !== 0) throw new StepError(`${what} failed:\n${(res.stderr || res.stdout).trim()}`);
  return res.stdout;
}

/** NUL-separated paths, as git prints them with -z. */
const names = (text) => text.split("\0").filter(Boolean);

/** The files `git status -z` reports. A rename takes two fields, the new path then the old, and both count. */
function statusFiles(text) {
  const fields = names(text);
  const files = [];
  for (let i = 0; i < fields.length; i++) {
    files.push(fields[i].slice(3));
    if (/^[RC]/.test(fields[i])) files.push(fields[++i]);
  }
  return files;
}

/**
 * Refuses to start unless the repository is on a branch with an upstream,
 * every local commit is pushed, no merge or rebase is under way, and
 * nothing outside the folder is staged.
 */
async function preflight(top, prefix, inFolder) {
  for (const marker of ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD"]) {
    const where = (await mustGit(top, ["rev-parse", "--git-path", marker], "reading the repository")).trim();
    if (fs.existsSync(path.resolve(top, where))) throw new StepError("Refused: a merge or rebase is under way. Finish or abort it first.");
  }
  if ((await git(top, ["symbolic-ref", "-q", "HEAD"])).code !== 0) throw new StepError("Refused: HEAD is detached, so there is no branch to push.");
  if ((await git(top, ["rev-parse", "--abbrev-ref", "@{upstream}"])).code !== 0) throw new StepError("Refused: the branch has no upstream to push to.");
  const unpushed = (await mustGit(top, ["rev-list", "@{upstream}..HEAD"], "reading unpushed commits")).trim();
  if (unpushed) throw new StepError("Refused: the branch has commits that aren't pushed, and pushing would send them too. Push or drop them first.");
  const staged = names(await mustGit(top, ["diff", "--cached", "--name-only", "-z"], "reading the index")).filter((file) => !inFolder(file));
  if (staged.length) throw new StepError(`Refused: files outside ${prefix} are staged: ${staged.join(", ")}`);
}

/**
 * The folder's last commit, when the folder has nothing left to commit:
 * someone else, such as an editor's auto-backup, already committed it.
 */
async function alreadyCommitted(top, prefix) {
  const last = (await git(top, ["log", "-1", "--format=%H%x00%s", "--", prefix])).stdout.trim();
  if (!last) return { committed: false, reason: "nothing to commit" };
  const [sha, subject] = last.split("\0");
  const pushed = (await git(top, ["merge-base", "--is-ancestor", sha, "@{upstream}"])).code === 0;
  return { committed: false, reason: "already committed", sha, subject, pushed };
}

/**
 * Commits the changed files in `folder`, skipping the subfolders in
 * `exclude`, and pushes them. When the folder has no changes, it says which
 * commit already holds them and whether that commit is pushed, and writes
 * nothing. Before writing anything it refuses unless the push would carry
 * only that commit, and asks `confirm`, listing the files; `confirm`
 * returns true, or false or {reason, detail} to stop. It commits through
 * the repository's hooks as `<author>: <message>`, checks the commit
 * touches only the folder, then pulls with rebase and pushes. A refusal
 * before the commit puts the index back as it was.
 * Returns {committed, sha, files, pushed} or {committed: false, reason}.
 */
export async function commitFolder({ folder, exclude = [], author, message, confirm, progress = () => {} }) {
  const top = (await mustGit(folder, ["rev-parse", "--show-toplevel"], "finding the repository")).trim();
  const relTop = (dir) => `${path.relative(top, dir).split(path.sep).join("/")}/`;
  const prefix = relTop(folder);
  const skipped = exclude.map(relTop);
  const inFolder = (file) => file.startsWith(prefix) && !skipped.some((sub) => file.startsWith(sub));

  const status = await mustGit(top, ["status", "--porcelain", "-z", "--untracked-files=all", "--", prefix], "reading the folder");
  const changed = statusFiles(status).filter(inFolder);
  if (!changed.length) return alreadyCommitted(top, prefix);
  await preflight(top, prefix, inFolder);

  const subject = `${author}: ${message}`;
  const answer = await confirm(`Commit and push "${subject}" with these files?\n${changed.join("\n")}`);
  if (answer !== true) return { committed: false, reason: "declined", ...(answer || {}) };

  const index = (await mustGit(top, ["write-tree"], "saving the index")).trim();
  const restore = () => git(top, ["read-tree", index]);
  progress("staging the spec's files");
  const added = await git(top, ["add", "-A", "--", ...changed]);
  if (added.code !== 0) {
    await restore();
    throw new StepError(`Staging failed, so nothing was committed:\n${added.stderr.trim()}`);
  }
  if ((await git(top, ["diff", "--cached", "--quiet", "--", ...changed])).code === 0) {
    // Committed by someone else between the status and the staging.
    await restore();
    return alreadyCommitted(top, prefix);
  }

  progress("committing through the repository's hooks");
  const commit = await git(top, ["commit", "-m", subject]);
  if (commit.code !== 0) {
    await restore();
    throw new StepError(`The commit failed, so nothing was committed:\n${(commit.stderr + commit.stdout).trim()}`);
  }
  const files = names(await mustGit(top, ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "-z", "HEAD"], "reading the commit"));
  const strays = files.filter((file) => !inFolder(file));
  if (strays.length) {
    await mustGit(top, ["reset", "-q", "--soft", "HEAD~1"], "undoing the commit");
    await restore();
    throw new StepError(`Refused: the commit touched files outside the spec's folder, so it was undone: ${strays.join(", ")}`);
  }
  const sha = (await mustGit(top, ["rev-parse", "HEAD"], "reading HEAD")).trim();
  const notPushed = (why) => new StepError(`Committed ${sha.slice(0, 12)} locally, but it isn't pushed: ${why}`);

  progress("pulling with rebase");
  const pull = await git(top, ["pull", "--rebase", "--autostash"]);
  if (pull.code !== 0) {
    await git(top, ["rebase", "--abort"]);
    throw notPushed(`the pull failed, so the rebase was undone.\n${(pull.stderr || pull.stdout).trim()}`);
  }
  const conflicted = names(await mustGit(top, ["diff", "--name-only", "--diff-filter=U", "-z"], "reading the working tree"));
  if (conflicted.length) throw notPushed(`putting back uncommitted changes conflicted in ${conflicted.join(", ")}. Resolve them, then push.`);

  progress("pushing");
  const push = await git(top, ["push"]);
  if (push.code !== 0) throw notPushed((push.stderr || push.stdout).trim());
  return { committed: true, sha: (await mustGit(top, ["rev-parse", "HEAD"], "reading HEAD")).trim(), files, pushed: true };
}

/** The file as its repository's HEAD has it, or null when HEAD doesn't have it. */
export async function committedText(file) {
  const res = await git(path.dirname(file), ["show", `HEAD:./${path.basename(file)}`]);
  return res.code === 0 ? res.stdout : null;
}
