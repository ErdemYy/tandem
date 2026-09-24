import { useEffect, useMemo, useRef, useState } from 'react';

/**
 * A modal command list, opened with Cmd/Ctrl+K.
 *
 * The palette itself is dumb — it takes a list of {id, label, run} entries, filters by
 * substring against `label` and `hint`, and calls `run` when the user hits Enter or
 * clicks. The page builds the list every render from the current workspace state, so
 * the commands displayed always match what the user is actually looking at.
 */

export interface Command {
  readonly id: string;
  readonly label: string;
  readonly hint?: string;
  readonly run: () => void;
}

export interface CommandPaletteProps {
  readonly open: boolean;
  readonly commands: readonly Command[];
  readonly onClose: () => void;
}

/**
 * Substring match over label and hint, case-insensitive. Empty query returns every
 * command unchanged so the palette shows the full list on open — this is what "type
 * to filter" means in every other palette people know.
 */
export function filterCommands(commands: readonly Command[], query: string): readonly Command[] {
  const q = query.trim().toLowerCase();
  if (q === '') return commands;
  return commands.filter((command) => {
    const hay = `${command.label} ${command.hint ?? ''}`.toLowerCase();
    return hay.includes(q);
  });
}

export function CommandPalette({
  open,
  commands,
  onClose,
}: CommandPaletteProps): React.ReactElement | null {
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const filtered = useMemo(() => filterCommands(commands, query), [query, commands]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setHighlight(0);
      // Focus the input after the modal is in the tree.
      queueMicrotask(() => inputRef.current?.focus());
    }
  }, [open]);

  useEffect(() => {
    if (highlight >= filtered.length) setHighlight(Math.max(0, filtered.length - 1));
  }, [filtered.length, highlight]);

  useEffect(() => {
    if (!open) return;
    const item = listRef.current?.querySelector<HTMLElement>(`[data-index="${String(highlight)}"]`);
    item?.scrollIntoView({ block: 'nearest' });
  }, [highlight, open]);

  if (!open) return null;

  function run(index: number): void {
    const command = filtered[index];
    if (command === undefined) return;
    // Close first, so a command that opens another dialog does not race the palette's
    // own state — Escape-on-nested-modal is the kind of bug this order avoids.
    onClose();
    command.run();
  }

  return (
    <div
      className="ws-palette-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      data-testid="palette-backdrop"
    >
      <div
        className="ws-palette"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        data-testid="palette"
      >
        <input
          ref={inputRef}
          type="text"
          className="ws-palette-input"
          value={query}
          placeholder="Type a command…"
          aria-label="Command"
          data-testid="palette-input"
          onChange={(event) => {
            setQuery(event.target.value);
            setHighlight(0);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              onClose();
              return;
            }
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setHighlight((h) => Math.min(filtered.length - 1, h + 1));
              return;
            }
            if (event.key === 'ArrowUp') {
              event.preventDefault();
              setHighlight((h) => Math.max(0, h - 1));
              return;
            }
            if (event.key === 'Enter') {
              event.preventDefault();
              run(highlight);
            }
          }}
        />
        <ul ref={listRef} className="ws-palette-list" role="listbox">
          {filtered.map((command, index) => (
            <li
              key={command.id}
              role="option"
              aria-selected={index === highlight}
              data-index={index}
              className={`ws-palette-item${index === highlight ? ' ws-palette-item-active' : ''}`}
              data-testid={`palette-item-${command.id}`}
              onMouseEnter={() => {
                setHighlight(index);
              }}
              onClick={() => {
                run(index);
              }}
            >
              <span className="ws-palette-label">{command.label}</span>
              {command.hint !== undefined && (
                <span className="ws-palette-hint">{command.hint}</span>
              )}
            </li>
          ))}
          {filtered.length === 0 && (
            <li className="ws-palette-empty muted" role="option" aria-selected="false">
              No commands match “{query}”.
            </li>
          )}
        </ul>
      </div>
    </div>
  );
}
