/**
 * Where to go after signing in, from the login page's `?next=`: a tool's
 * path when `next` is one of `toolHrefs` (the `NAV` hrefs) exactly, with or
 * without its trailing slash, otherwise null. The public tool pages send people here with it
 * (`connectHref` in lib/tool-pages.ts).
 *
 * The query string is anyone's to write, so only known tool paths survive.
 * The server checks the path again (`safePostLoginPath`) before using it.
 */
export function loginNextPath(search: string, toolHrefs: readonly string[]): string | null {
  const raw = new URLSearchParams(search).get("next");
  if (!raw) return null;
  const bare = raw.length > 1 ? raw.replace(/\/+$/, "") : raw;
  return toolHrefs.includes(bare) ? `${bare}/` : null;
}
