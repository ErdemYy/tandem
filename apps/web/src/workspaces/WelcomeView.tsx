import type { FileSummary } from '@tandem/crdt';

/**
 * The "no file open" pane. VS Code shows a welcome page here with a recent
 * files column and a shortcuts column; we borrow the shape so the empty
 * state feels intentional rather than blank.
 */

export interface WelcomeViewProps {
  readonly workspaceTitle: string;
  readonly recentFiles: readonly FileSummary[];
  readonly canEdit: boolean;
  readonly onOpen: (fileId: string) => void;
  readonly onNewFile: () => void;
  readonly onOpenPalette: () => void;
}

export function WelcomeView({
  workspaceTitle,
  recentFiles,
  canEdit,
  onOpen,
  onNewFile,
  onOpenPalette,
}: WelcomeViewProps): React.ReactElement {
  return (
    <div className="ws-welcome" data-testid="workspace-welcome">
      <div className="ws-welcome-inner">
        <header className="ws-welcome-head">
          <h1 className="ws-welcome-title">{workspaceTitle || 'Tandem'}</h1>
          <p className="ws-welcome-sub">
            Real-time collaborative editing on a custom sequence CRDT.
          </p>
        </header>

        <div className="ws-welcome-grid">
          <section className="ws-welcome-card">
            <h2>Start</h2>
            <ul>
              {canEdit && (
                <li>
                  <button type="button" onClick={onNewFile}>
                    <span className="ws-welcome-arrow" aria-hidden>
                      +
                    </span>
                    New file…
                  </button>
                </li>
              )}
              <li>
                <button type="button" onClick={onOpenPalette}>
                  <span className="ws-welcome-arrow" aria-hidden>
                    ⌘K
                  </span>
                  Command palette
                </button>
              </li>
            </ul>
          </section>

          <section className="ws-welcome-card">
            <h2>Recent files</h2>
            {recentFiles.length === 0 ? (
              <p className="ws-welcome-empty muted">
                No files yet. {canEdit ? 'Create one to get started.' : 'A member will add files.'}
              </p>
            ) : (
              <ul>
                {recentFiles.slice(0, 8).map((file) => (
                  <li key={file.id}>
                    <button
                      type="button"
                      onClick={() => {
                        onOpen(file.id);
                      }}
                      title={file.path}
                    >
                      <span className="ws-welcome-arrow" aria-hidden>
                        →
                      </span>
                      <span className="ws-welcome-path">{file.path}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>

        <footer className="ws-welcome-foot">
          Tip: Ctrl/⌘+K opens the command palette · Ctrl/⌘+F searches the current file
        </footer>
      </div>
    </div>
  );
}
