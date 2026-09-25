import { describe, expect, it } from 'vitest';

import { formatDate, formatSize } from './VersionPanel.js';

describe('formatSize', () => {
  it('shows bytes for anything under 1 kB', () => {
    expect(formatSize(0)).toBe('0 B');
    expect(formatSize(512)).toBe('512 B');
    expect(formatSize(1023)).toBe('1023 B');
  });

  it('switches to kB at the 1 kB boundary', () => {
    expect(formatSize(1024)).toBe('1.0 kB');
    expect(formatSize(2048)).toBe('2.0 kB');
  });

  it('switches to MB at the 1 MB boundary', () => {
    expect(formatSize(1024 * 1024)).toBe('1.0 MB');
    expect(formatSize(3 * 1024 * 1024 + 500 * 1024)).toBe('3.5 MB');
  });
});

describe('formatDate', () => {
  it('renders a valid ISO string via toLocaleString', () => {
    const iso = '2026-09-25T12:00:00.000Z';
    // toLocaleString output varies by locale, so only assert non-empty and not the
    // raw ISO — the round-trip through Date.toLocaleString is what we're checking.
    const out = formatDate(iso);
    expect(out.length).toBeGreaterThan(0);
    expect(out).not.toBe(iso);
  });

  it('returns the input unchanged when it does not parse', () => {
    expect(formatDate('not a date')).toBe('not a date');
  });
});
