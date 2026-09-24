/**
 * Small pure helpers for the file-tree UI.
 *
 * Kept separate from the components so the logic is testable in the same `node`
 * environment the rest of the suite uses — the components themselves need a DOM
 * to render, and none of these helpers do.
 */

/**
 * Normalise a user-entered path: trim, collapse doubled slashes, force a leading `/`.
 * Returns `null` for anything that would round-trip to the empty path — the caller
 * treats that as "the user changed their mind" and does nothing.
 */
export function normalisePath(input: string): string | null {
  const trimmed = input.trim();
  if (trimmed === '' || trimmed === '/') return null;
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withLeading.replace(/\/+/g, '/');
}

/** The last segment of a path, or the whole path when there is no slash. */
export function basename(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx < 0 ? path : path.slice(idx + 1);
}

/**
 * The parent directory of a path, empty when there is no meaningful parent.
 * "/a" → "" (top level, no directory to show), "/a/b" → "/a".
 */
export function directory(path: string): string {
  const idx = path.lastIndexOf('/');
  if (idx <= 0) return '';
  return path.slice(0, idx);
}

/**
 * Cheap extension-to-language mapper. Returns `null` for anything we do not have a
 * bundled syntax pack for, so the editor falls back to plain text rather than
 * pulling in a language pack per file.
 */
export function languageFromPath(path: string): string | null {
  const idx = path.lastIndexOf('.');
  if (idx < 0) return null;
  const ext = path.slice(idx + 1).toLowerCase();
  // Deliberately narrow: markdown is the only pack we bundle today. Every other
  // token is a hint for a language switcher we do not have yet.
  const known: Record<string, string> = {
    md: 'markdown',
    markdown: 'markdown',
    ts: 'typescript',
    tsx: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    json: 'json',
    css: 'css',
    html: 'html',
  };
  return known[ext] ?? null;
}
