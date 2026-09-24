import { describe, expect, it } from 'vitest';

import { filterCommands, type Command } from './CommandPalette.js';

function cmd(id: string, label: string, hint?: string): Command {
  return {
    id,
    label,
    ...(hint === undefined ? {} : { hint }),
    run: () => {
      /* not called */
    },
  };
}

describe('filterCommands', () => {
  const commands: readonly Command[] = [
    cmd('file.new', 'New file…', 'Add a new file'),
    cmd('file.close.active', 'Close /src/index.ts', 'Close the current file'),
    cmd('file.open.abc', 'Open /README.md', 'Switch to this file'),
    cmd('back', 'Back to workspaces'),
  ];

  it('returns everything for an empty or whitespace query', () => {
    expect(filterCommands(commands, '')).toEqual(commands);
    expect(filterCommands(commands, '   ')).toEqual(commands);
  });

  it('matches on the label', () => {
    const out = filterCommands(commands, 'index');
    expect(out).toHaveLength(1);
    expect(out[0]?.id).toBe('file.close.active');
  });

  it('matches on the hint when the label does not have the word', () => {
    // "switch" is only in a hint.
    const out = filterCommands(commands, 'switch');
    expect(out.map((c) => c.id)).toEqual(['file.open.abc']);
  });

  it('ignores case', () => {
    const out = filterCommands(commands, 'NEW');
    expect(out.map((c) => c.id)).toEqual(['file.new']);
  });

  it('trims whitespace around the query', () => {
    const out = filterCommands(commands, '   back   ');
    expect(out.map((c) => c.id)).toEqual(['back']);
  });

  it('returns an empty list when nothing matches', () => {
    expect(filterCommands(commands, 'zzz')).toEqual([]);
  });
});
