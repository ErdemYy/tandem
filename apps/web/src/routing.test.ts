import { describe, expect, it } from 'vitest';

import { parseRoute, pathOf, type Route } from './routing.js';

describe('routing', () => {
  it('reads the top-level routes', () => {
    expect(parseRoute('/')).toEqual({ name: 'list' });
    expect(parseRoute('')).toEqual({ name: 'list' });
  });

  it('reads workspace routes with and without a file segment', () => {
    expect(parseRoute('/w/ws-1')).toEqual({ name: 'workspace', id: 'ws-1', fileId: null });
    expect(parseRoute('/w/ws-1/f/file-42')).toEqual({
      name: 'workspace',
      id: 'ws-1',
      fileId: 'file-42',
    });
  });

  it('reads a join token for a workspace share link', () => {
    expect(parseRoute('/join/token-xyz')).toEqual({ name: 'join', token: 'token-xyz' });
  });

  it('falls back to the list for anything it does not recognise', () => {
    expect(parseRoute('/nonsense/here')).toEqual({ name: 'list' });
    expect(parseRoute('/w')).toEqual({ name: 'list' });
    // Half a deep link — missing fileId after `/f` — resolves to the workspace
    // itself, so a broken link at least lands somewhere useful.
    expect(parseRoute('/w/ws-1/f')).toEqual({ name: 'workspace', id: 'ws-1', fileId: null });
  });

  it('round-trips every route through its path', () => {
    const routes: Route[] = [
      { name: 'list' },
      { name: 'workspace', id: 'ws/one', fileId: null },
      { name: 'workspace', id: 'ws/one', fileId: 'file id/with/slashes' },
      { name: 'join', token: 't/o k' },
    ];
    for (const route of routes) {
      expect(parseRoute(pathOf(route))).toEqual(route);
    }
  });

  it('does not collide with the API paths the dev server proxies', () => {
    // `/share/:token` is the server route the client redeems at `/join`.
    expect(parseRoute('/share/anything')).toEqual({ name: 'list' });
    expect(parseRoute('/workspaces')).toEqual({ name: 'list' });
  });
});
