import { describe, expect, it } from 'vitest';

import { parseRoute, pathOf, type Route } from './routing.js';

describe('routing', () => {
  it('reads the top-level routes', () => {
    expect(parseRoute('/')).toEqual({ name: 'list' });
    expect(parseRoute('')).toEqual({ name: 'list' });
    expect(parseRoute('/d/abc-123')).toEqual({ name: 'document', id: 'abc-123' });
    expect(parseRoute('/join/tok')).toEqual({ name: 'join', token: 'tok' });
  });

  it('reads workspace routes with and without a file segment', () => {
    expect(parseRoute('/w/ws-1')).toEqual({ name: 'workspace', id: 'ws-1', fileId: null });
    expect(parseRoute('/w/ws-1/f/file-42')).toEqual({
      name: 'workspace',
      id: 'ws-1',
      fileId: 'file-42',
    });
    expect(parseRoute('/jw/token-xyz')).toEqual({ name: 'join-workspace', token: 'token-xyz' });
  });

  it('falls back to the list for anything it does not recognise', () => {
    expect(parseRoute('/nonsense/here')).toEqual({ name: 'list' });
    expect(parseRoute('/d')).toEqual({ name: 'list' });
    expect(parseRoute('/w')).toEqual({ name: 'list' });
    // Half a workspace deep link — missing fileId after `/f` — resolves to the workspace
    // itself, so a broken link at least lands somewhere useful.
    expect(parseRoute('/w/ws-1/f')).toEqual({ name: 'workspace', id: 'ws-1', fileId: null });
  });

  it('round-trips every route through its path', () => {
    const routes: Route[] = [
      { name: 'list' },
      { name: 'document', id: 'a/b c' },
      { name: 'join', token: 'tok/en' },
      { name: 'workspace', id: 'ws/one', fileId: null },
      { name: 'workspace', id: 'ws/one', fileId: 'file id/with/slashes' },
      { name: 'join-workspace', token: 't/o k' },
    ];
    for (const route of routes) {
      expect(parseRoute(pathOf(route))).toEqual(route);
    }
  });

  it('does not collide with the API paths the dev server proxies', () => {
    // `/share/:token` and `/workspace-share/:token` belong to the server; the client
    // redeems them at `/join` and `/jw` respectively.
    expect(parseRoute('/share/anything')).toEqual({ name: 'list' });
    expect(parseRoute('/workspace-share/anything')).toEqual({ name: 'list' });
    expect(parseRoute('/docs')).toEqual({ name: 'list' });
    expect(parseRoute('/workspaces')).toEqual({ name: 'list' });
  });
});
