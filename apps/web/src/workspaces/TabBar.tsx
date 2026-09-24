import type { FileSummary } from '@tandem/crdt';

import { basename, directory } from './paths.js';

/**
 * The row of open files at the top of the editor pane.
 *
 * Only files this tab has explicitly opened appear here — the workspace as a whole may
 * hold hundreds, but at any moment the user is looking at a handful. Middle-click closes
 * (a widely-used editor idiom), the ✕ closes too, and clicking anywhere else selects.
 */

export interface TabBarProps {
  readonly openFileIds: readonly string[];
  readonly files: readonly FileSummary[];
  readonly activeFileId: string | null;
  readonly onSelect: (fileId: string) => void;
  readonly onClose: (fileId: string) => void;
}

export function TabBar({
  openFileIds,
  files,
  activeFileId,
  onSelect,
  onClose,
}: TabBarProps): React.ReactElement | null {
  if (openFileIds.length === 0) return null;

  const byId = new Map(files.map((file) => [file.id, file]));

  return (
    <div className="ws-tabbar" role="tablist" aria-label="Open files">
      {openFileIds.map((fileId) => {
        const file = byId.get(fileId);
        const label = file?.path ?? '(deleted)';
        const isActive = fileId === activeFileId;
        return (
          <div
            key={fileId}
            role="tab"
            aria-selected={isActive}
            className={`ws-tab${isActive ? ' ws-tab-active' : ''}${file === undefined ? ' ws-tab-missing' : ''}`}
            data-testid={`tab-${fileId}`}
            onMouseDown={(event) => {
              // Middle-click closes; left-click selects (buttons carry it themselves).
              if (event.button === 1) {
                event.preventDefault();
                onClose(fileId);
              }
            }}
          >
            <button
              type="button"
              className="ws-tab-label"
              onClick={() => {
                onSelect(fileId);
              }}
              title={label}
            >
              <span className="ws-tab-name">{basename(label)}</span>
              {file !== undefined && file.path !== basename(file.path) && (
                <span className="ws-tab-dir">{directory(file.path)}</span>
              )}
            </button>
            <button
              type="button"
              className="ws-tab-close"
              aria-label={`Close ${label}`}
              title="Close"
              data-testid={`tab-close-${fileId}`}
              onClick={(event) => {
                event.stopPropagation();
                onClose(fileId);
              }}
            >
              ×
            </button>
          </div>
        );
      })}
    </div>
  );
}
