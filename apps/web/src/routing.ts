/**
 * A handful of routes and a back button.
 *
 * A router library would be four hundred kilobytes and a new dependency to justify for
 * this many paths. The whole thing is here and it uses the History API so links and the
 * back button behave normally.
 */

export type Route =
  | { readonly name: 'list' }
  | { readonly name: 'document'; readonly id: string }
  | { readonly name: 'join'; readonly token: string }
  | { readonly name: 'workspace'; readonly id: string; readonly fileId: string | null }
  | { readonly name: 'join-workspace'; readonly token: string };

export function parseRoute(pathname: string): Route {
  const parts = pathname.split('/').filter((part) => part.length > 0);
  if (parts[0] === 'd' && parts[1] !== undefined) {
    return { name: 'document', id: decodeURIComponent(parts[1]) };
  }
  if (parts[0] === 'join' && parts[1] !== undefined) {
    return { name: 'join', token: decodeURIComponent(parts[1]) };
  }
  if (parts[0] === 'w' && parts[1] !== undefined) {
    // `/w/:id/f/:fileId` opens the workspace with that file active; the `f/` middle
    // segment makes the shape unambiguous, and something the parser can round-trip
    // without escaping a fileId that happens to look like a keyword.
    const id = decodeURIComponent(parts[1]);
    if (parts[2] === 'f' && parts[3] !== undefined) {
      return { name: 'workspace', id, fileId: decodeURIComponent(parts[3]) };
    }
    return { name: 'workspace', id, fileId: null };
  }
  if (parts[0] === 'jw' && parts[1] !== undefined) {
    return { name: 'join-workspace', token: decodeURIComponent(parts[1]) };
  }
  return { name: 'list' };
}

export function pathOf(route: Route): string {
  switch (route.name) {
    case 'document':
      return `/d/${encodeURIComponent(route.id)}`;
    case 'join':
      return `/join/${encodeURIComponent(route.token)}`;
    case 'workspace': {
      const base = `/w/${encodeURIComponent(route.id)}`;
      return route.fileId === null ? base : `${base}/f/${encodeURIComponent(route.fileId)}`;
    }
    case 'join-workspace':
      return `/jw/${encodeURIComponent(route.token)}`;
    case 'list':
      return '/';
  }
}

export function navigate(route: Route): void {
  history.pushState(null, '', pathOf(route));
  dispatchEvent(new PopStateEvent('popstate'));
}

/**
 * Change the URL without triggering a `popstate` — used when route state changes for
 * a reason internal to the page (e.g. the active file switched, so the deep link
 * should follow) and the caller has already updated its own React state.
 */
export function replaceUrl(route: Route): void {
  history.replaceState(null, '', pathOf(route));
}
