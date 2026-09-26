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
  /**
   * Group heading shown above this command's row in the list. When any command
   * in the array carries one, the palette groups; when none do, it renders a
   * flat list unchanged, so the field is purely additive.
   */
  readonly group?: string;
  /**
   * Small leading icon rendered before the label. React element rather than an
   * icon-name enum so the same lucide-style stroke SVGs used elsewhere in the
   * shell can be dropped in without a mapping table.
   */
  readonly icon?: React.ReactElement;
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

  const hasGroups = filtered.some((command) => command.group !== undefined);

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
        <div className="ws-palette-input-row">
          <svg
            className="ws-palette-input-icon"
            viewBox="0 0 20 20"
            width="16"
            height="16"
            aria-hidden
          >
            <circle cx="9" cy="9" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
            <line
              x1="13"
              y1="13"
              x2="17"
              y2="17"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
            />
          </svg>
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
          <kbd className="ws-palette-esc" aria-hidden>
            Esc
          </kbd>
        </div>
        <ul ref={listRef} className="ws-palette-list" role="listbox">
          {filtered.map((command, index) => {
            const previous = index > 0 ? filtered[index - 1] : undefined;
            const groupChanged = hasGroups && command.group !== previous?.group;
            return (
              <div key={command.id}>
                {groupChanged && command.group !== undefined && (
                  <div className="ws-palette-group-head" aria-hidden>
                    {command.group}
                  </div>
                )}
                <li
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
                  <span className="ws-palette-item-lead">
                    {command.icon !== undefined && (
                      <span className="ws-palette-item-icon" aria-hidden>
                        {command.icon}
                      </span>
                    )}
                    <span className="ws-palette-label">{command.label}</span>
                  </span>
                  {command.hint !== undefined && (
                    <span className="ws-palette-hint">{command.hint}</span>
                  )}
                </li>
              </div>
            );
          })}
          {filtered.length === 0 && (
            <li className="ws-palette-empty muted" role="option" aria-selected="false">
              No commands match “{query}”.
            </li>
          )}
        </ul>
        <div className="ws-palette-foot" aria-hidden>
          <span className="ws-palette-foot-hint">
            <kbd>↑</kbd>
            <kbd>↓</kbd>
            to navigate
          </span>
          <span className="ws-palette-foot-hint">
            <kbd>↵</kbd>
            to run
          </span>
          <span className="ws-palette-foot-hint">
            <kbd>Esc</kbd>
            to close
          </span>
        </div>
      </div>
    </div>
  );
}
