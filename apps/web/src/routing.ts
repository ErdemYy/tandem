/**
 * Three routes and a back button.
 *
 * A router library would be four hundred kilobytes and a new dependency to justify for
 * `/`, `/d/:id` and `/join/:token`. This is the whole thing, and it uses the History
 * API so links and the back button behave normally.
 */

export type Route =
  | { readonly name: 'list' }
  | { readonly name: 'document'; readonly id: string }
  | { readonly name: 'join'; readonly token: string };

export function parseRoute(pathname: string): Route {
  const parts = pathname.split('/').filter((part) => part.length > 0);
  if (parts[0] === 'd' && parts[1] !== undefined) {
    return { name: 'document', id: decodeURIComponent(parts[1]) };
  }
  if (parts[0] === 'join' && parts[1] !== undefined) {
    return { name: 'join', token: decodeURIComponent(parts[1]) };
  }
  return { name: 'list' };
}

export function pathOf(route: Route): string {
  switch (route.name) {
    case 'document':
      return `/d/${encodeURIComponent(route.id)}`;
    case 'join':
      return `/join/${encodeURIComponent(route.token)}`;
    case 'list':
      return '/';
  }
}

export function navigate(route: Route): void {
  history.pushState(null, '', pathOf(route));
  dispatchEvent(new PopStateEvent('popstate'));
}
