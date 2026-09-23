import { useEffect } from 'react';

/**
 * Keyboard shortcuts — what actually works in this editor, no aspirational entries.
 *
 * The bindings come from CodeMirror's `defaultKeymap` and `historyKeymap`, plus the
 * two global hooks the app adds itself (Escape to close panels, `?` to open this
 * dialog). Mac users see `⌘` where the rest see `Ctrl`.
 */

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform);
const mod = isMac ? '⌘' : 'Ctrl';

interface Shortcut {
  readonly keys: readonly string[];
  readonly label: string;
}

const groups: readonly { title: string; items: readonly Shortcut[] }[] = [
  {
    title: 'Editing',
    items: [
      { keys: [mod, 'Z'], label: 'Undo' },
      { keys: [mod, 'Shift', 'Z'], label: 'Redo' },
      { keys: [mod, 'A'], label: 'Select all' },
      { keys: [mod, 'X'], label: 'Cut' },
      { keys: [mod, 'C'], label: 'Copy' },
      { keys: [mod, 'V'], label: 'Paste' },
    ],
  },
  {
    title: 'Navigation',
    items: [
      { keys: [mod, '←'], label: 'Move by word' },
      { keys: [mod, '→'], label: 'Move by word' },
      { keys: ['Home'], label: 'Line start' },
      { keys: ['End'], label: 'Line end' },
      { keys: [mod, 'Home'], label: 'Document start' },
      { keys: [mod, 'End'], label: 'Document end' },
    ],
  },
  {
    title: 'App',
    items: [
      { keys: ['?'], label: 'Open this dialog' },
      { keys: ['Esc'], label: 'Close panels and dialogs' },
    ],
  },
];

export function ShortcutsDialog({ onClose }: { onClose: () => void }): React.ReactElement {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
    };
    addEventListener('keydown', onKey);
    return () => {
      removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  return (
    <div
      className="overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="card shortcuts-card"
        role="dialog"
        aria-label="Keyboard shortcuts"
        data-testid="shortcuts-dialog"
      >
        <h2>Keyboard shortcuts</h2>
        <div className="shortcuts-body">
          {groups.map((group) => (
            <section key={group.title} className="shortcut-group">
              <div className="share-section-label">{group.title}</div>
              <ul className="shortcut-list">
                {group.items.map((item) => (
                  <li key={item.label + item.keys.join('+')}>
                    <span className="shortcut-label">{item.label}</span>
                    <span className="shortcut-keys">
                      {item.keys.map((key, i) => (
                        <span key={String(i) + key}>
                          <kbd>{key}</kbd>
                          {i < item.keys.length - 1 && <span className="shortcut-plus">+</span>}
                        </span>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
        <div className="dialog-footer">
          <button type="button" className="link" onClick={onClose} data-testid="close-shortcuts">
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
