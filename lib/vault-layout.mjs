/**
 * Where a spec key sits in a vault folder.
 *
 * A layout is a relative path with one `{project}` segment. The key
 * `<project>/<file>.md` is `<layout>/<file>.md` with the project filled in.
 * The default, `{project}`, is the key itself: the folder holds
 * `<project>/<file>.md`, as the local viewer's root does. A vault that keeps
 * specs elsewhere names its layout, for example `projects/{project}/specs`.
 *
 * The CLIs read MDVIEW_VAULT_LAYOUT. The Worker reads VAULT_LAYOUT, for the
 * `vaultPath` in its comment notifications. No Node imports: the Worker
 * bundles this file.
 */
export const DEFAULT_VAULT_LAYOUT = "{project}";
const PROJECT = "{project}";

export class VaultLayoutError extends Error {}

/** `{ text, before, after }`: the segments before and after `{project}`. Empty or unset is the default. */
export function vaultLayout(value) {
  const text = String(value ?? "").trim().replaceAll("\\", "/").replace(/^\.\/+/, "").replace(/\/+$/, "") || DEFAULT_VAULT_LAYOUT;
  const segments = text.split("/");
  const at = segments.indexOf(PROJECT);
  const bad =
    text.startsWith("/") ||
    at < 0 ||
    segments.lastIndexOf(PROJECT) !== at ||
    segments.some((segment) => !segment || segment === "." || segment === ".." || (segment !== PROJECT && /[{}]/.test(segment)));
  if (bad) throw new VaultLayoutError(`A vault layout is a relative path with one {project} segment, such as projects/{project}/specs, not ${value}.`);
  return { text, before: segments.slice(0, at), after: segments.slice(at + 1) };
}

/** True when vault paths are the spec keys themselves. */
export function isKeyLayout(layout) {
  return !layout.before.length && !layout.after.length;
}

/** The vault-relative POSIX path of a key, or of a project folder when the key has no file. */
export function vaultPathForKey(layout, key) {
  const [project, ...rest] = String(key).split("/");
  return [...layout.before, project, ...layout.after, ...rest].join("/");
}

/**
 * A vault-relative POSIX path as `{ project, rest }`, where `rest` is the path
 * under the project's folder ("" for the folder itself), or null when the path
 * is not in the layout. `anywhere` also finds the layout inside a longer path,
 * such as an absolute one; it finds nothing in the key layout, where every
 * path would match.
 */
export function splitVaultPath(layout, relPosix, { anywhere = false } = {}) {
  const segments = String(relPosix).replaceAll("\\", "/").replace(/^\.\/+/, "").replace(/\/+$/, "").split("/");
  const width = layout.before.length + 1 + layout.after.length;
  const starts = anywhere ? (isKeyLayout(layout) ? [] : segments.map((_, i) => i)) : [0];
  for (const start of starts) {
    if (segments.length < start + width) break;
    const project = segments[start + layout.before.length];
    const matches =
      project &&
      layout.before.every((segment, i) => segments[start + i] === segment) &&
      layout.after.every((segment, i) => segments[start + layout.before.length + 1 + i] === segment);
    if (matches) return { project, rest: segments.slice(start + width).join("/") };
  }
  return null;
}
