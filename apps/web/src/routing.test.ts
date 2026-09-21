import { describe, expect, it } from 'vitest';

import { parseRoute, pathOf, type Route } from './routing.js';

describe('routing', () => {
  it('reads the three routes', () => {
    expect(parseRoute('/')).toEqual({ name: 'list' });
    expect(parseRoute('')).toEqual({ name: 'list' });
    expect(parseRoute('/d/abc-123')).toEqual({ name: 'document', id: 'abc-123' });
    expect(parseRoute('/join/tok')).toEqual({ name: 'join', token: 'tok' });
  });

  it('falls back to the list for anything it does not recognise', () => {
    expect(parseRoute('/nonsense/here')).toEqual({ name: 'list' });
    expect(parseRoute('/d')).toEqual({ name: 'list' });
  });

  it('round-trips every route through its path', () => {
    const routes: Route[] = [
      { name: 'list' },
      { name: 'document', id: 'a/b c' },
      { name: 'join', token: 'tok/en' },
    ];
    for (const route of routes) {
      expect(parseRoute(pathOf(route))).toEqual(route);
    }
  });

  it('does not collide with the API paths the dev server proxies', () => {
    // `/share/:token` belongs to the server, so the client redeems links at `/join`.
    expect(parseRoute('/share/anything')).toEqual({ name: 'list' });
    expect(parseRoute('/docs')).toEqual({ name: 'list' });
  });
});
