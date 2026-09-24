import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { shareLinkUrl } from './ShareDialog.js';

describe('shareLinkUrl', () => {
  const originalLocation = globalThis.location;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: { origin: 'https://tandem.example' },
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: originalLocation,
    });
    vi.restoreAllMocks();
  });

  it('joins the origin with the client-side redemption route', () => {
    expect(shareLinkUrl('abc-123')).toBe('https://tandem.example/join/abc-123');
  });

  it('URL-encodes the token so slashes and spaces round-trip', () => {
    expect(shareLinkUrl('t/o k')).toBe('https://tandem.example/join/t%2Fo%20k');
  });

  it('falls back to a relative path in a DOM-less environment', () => {
    Object.defineProperty(globalThis, 'location', { configurable: true, value: undefined });
    expect(shareLinkUrl('abc')).toBe('/join/abc');
  });
});
