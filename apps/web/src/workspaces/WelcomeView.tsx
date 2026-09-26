import type { FileSummary } from '@tandem/crdt';

/**
 * The "no file open" pane. VS Code shows a welcome page here with a recent
 * files column and a shortcuts column; we borrow the shape so the empty
 * state feels intentional rather than blank. The hero carries the Tandem
 * mark and workspace title; the Start card lists the two shortcuts most
 * readers reach for first; Recent files gets colour tiles per language;
 * a Learn card holds the keyboard cheatsheet.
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
        <header className="ws-welcome-hero">
          <span className="ws-welcome-mark" aria-hidden>
            <svg viewBox="0 0 32 32" width="26" height="26">
              <defs>
                <linearGradient id="ws-welcome-mark-grad" x1="0%" y1="0%" x2="100%" y2="100%">
                  <stop offset="0%" stopColor="currentColor" stopOpacity="1" />
                  <stop offset="100%" stopColor="currentColor" stopOpacity="0.6" />
                </linearGradient>
              </defs>
              <path
                d="M6 6h20l-6 6v14h-8V12L6 6z"
                fill="url(#ws-welcome-mark-grad)"
              />
            </svg>
          </span>
          <div className="ws-welcome-hero-copy">
            <h1 className="ws-welcome-title">{workspaceTitle || 'Tandem'}</h1>
            <p className="ws-welcome-sub">
              Real-time collaborative editing on a hand-written sequence CRDT.
            </p>
          </div>
        </header>

        <div className="ws-welcome-grid">
          <section className="ws-welcome-card">
            <h2>Start</h2>
            <ul>
              {canEdit && (
                <li>
                  <button type="button" onClick={onNewFile}>
                    <span className="ws-welcome-lead" aria-hidden>
                      <svg viewBox="0 0 16 16" width="14" height="14">
                        <line
                          x1="8"
                          y1="3"
                          x2="8"
                          y2="13"
                          stroke="currentColor"
                          strokeWidth="1.8"
                          strokeLinecap="round"
                        />
                        <line
                          x1="3"
                          y1="8"
                          x2="13"
                          y2="8"
                          stroke="currentColor"
                          strokeWidth="1.8"
                          strokeLinecap="round"
                        />
                      </svg>
                    </span>
                    <span className="ws-welcome-label">New file…</span>
                  </button>
                </li>
              )}
              <li>
                <button type="button" onClick={onOpenPalette}>
                  <span className="ws-welcome-lead" aria-hidden>
                    <svg viewBox="0 0 16 16" width="14" height="14">
                      <rect
                        x="2.5"
                        y="3.5"
                        width="11"
                        height="9"
                        rx="1.5"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.4"
                      />
                      <path
                        d="M5 8h6"
                        stroke="currentColor"
                        strokeWidth="1.4"
                        strokeLinecap="round"
                      />
                    </svg>
                  </span>
                  <span className="ws-welcome-label">Command palette</span>
                  <span className="ws-welcome-kbd" aria-hidden>
                    <kbd>⌘</kbd>
                    <kbd>K</kbd>
                  </span>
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
                      <span className="ws-welcome-lead" aria-hidden>
                        <WelcomeFileTile path={file.path} language={file.language} />
                      </span>
                      <span className="ws-welcome-path">{file.path}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="ws-welcome-card ws-welcome-card-learn">
            <h2>Learn</h2>
            <ul>
              <li>
                <div className="ws-welcome-shortcut">
                  <span className="ws-welcome-label">Command palette</span>
                  <span className="ws-welcome-kbd" aria-hidden>
                    <kbd>⌘</kbd>
                    <kbd>K</kbd>
                  </span>
                </div>
              </li>
              <li>
                <div className="ws-welcome-shortcut">
                  <span className="ws-welcome-label">Find in file</span>
                  <span className="ws-welcome-kbd" aria-hidden>
                    <kbd>⌘</kbd>
                    <kbd>F</kbd>
                  </span>
                </div>
              </li>
              <li>
                <div className="ws-welcome-shortcut">
                  <span className="ws-welcome-label">Find in workspace</span>
                  <span className="ws-welcome-kbd" aria-hidden>
                    <kbd>⌘</kbd>
                    <kbd>⇧</kbd>
                    <kbd>F</kbd>
                  </span>
                </div>
              </li>
              <li>
                <div className="ws-welcome-shortcut">
                  <span className="ws-welcome-label">Close file</span>
                  <span className="ws-welcome-kbd" aria-hidden>
                    <kbd>⌘</kbd>
                    <kbd>W</kbd>
                  </span>
                </div>
              </li>
            </ul>
          </section>
        </div>
      </div>
    </div>
  );
}

/** Small colour tile for the recent-files list — same resolution as the
 *  breadcrumbs' `FileTypeDot`. Scoped duplicate: three-property visual
 *  detail is cheaper to duplicate than to share through a component. */
function WelcomeFileTile({
  path,
  language,
}: {
  path: string;
  language: string | null;
}): React.ReactElement {
  const spec = resolveTileColor(path, language);
  if (spec === null) {
    return <span className="ws-welcome-file-tile ws-welcome-file-tile-generic" aria-hidden />;
  }
  return (
    <span className="ws-welcome-file-tile" style={{ background: spec.bg }} aria-hidden />
  );
}

function resolveTileColor(
  path: string,
  language: string | null,
): { readonly bg: string } | null {
  const idx = path.lastIndexOf('.');
  const ext = idx < 0 ? '' : path.slice(idx + 1).toLowerCase();
  return TILE_COLORS[language ?? ext] ?? TILE_COLORS[ext] ?? null;
}

const TILE_COLORS: Record<string, { readonly bg: string }> = {
  typescript: { bg: '#3178c6' },
  ts: { bg: '#3178c6' },
  tsx: { bg: '#3178c6' },
  javascript: { bg: '#f7df1e' },
  js: { bg: '#f7df1e' },
  jsx: { bg: '#f7df1e' },
  json: { bg: '#8b8b8b' },
  css: { bg: '#264de4' },
  html: { bg: '#e34c26' },
  markdown: { bg: '#455a64' },
  md: { bg: '#455a64' },
  py: { bg: '#3776ab' },
  rs: { bg: '#f79237' },
  go: { bg: '#00add8' },
  yml: { bg: '#cb171e' },
  yaml: { bg: '#cb171e' },
  sql: { bg: '#336791' },
  svg: { bg: '#ffb13b' },
};
