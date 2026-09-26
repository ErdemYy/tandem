import type { Role } from '@tandem/protocol';

import type { ConnectionStatus } from './client.js';

/**
 * The thin bar at the bottom of the shell.
 *
 * Small, glanceable, and the *only* place the "am I connected" state is affirmed while
 * the editor is what has the focus. `aria-live="polite"` on the wrapper lets a screen
 * reader announce "Offline" without stealing the focus from what someone is typing.
 */

export interface StatusBarProps {
  readonly status: ConnectionStatus;
  readonly role: Role | null;
  readonly peerCount: number;
  readonly pending: number;
  readonly activePath: string | null;
  /** Language of the active file, if any. `typescript`, `python`… — rendered
   *  as a small chip on the right (VS Code idiom). */
  readonly activeLanguage?: string | null;
  /** Primary caret position, 1-indexed. Null when no editor is open. */
  readonly caret?: { readonly line: number; readonly column: number } | null;
}

const STATUS_LABEL: Record<ConnectionStatus, string> = {
  connecting: 'Connecting…',
  synced: 'Connected',
  offline: 'Offline',
};

/** Pretty-print a language token for the status chip. Keeps the mapping close
 *  to the callers so a new language pack does not require a second table. */
const LANGUAGE_LABEL: Record<string, string> = {
  typescript: 'TypeScript',
  javascript: 'JavaScript',
  json: 'JSON',
  css: 'CSS',
  html: 'HTML',
  markdown: 'Markdown',
};

function languageLabel(language: string | null | undefined): string | null {
  if (language === null || language === undefined || language === '') return null;
  return LANGUAGE_LABEL[language] ?? language;
}

export function StatusBar({
  status,
  role,
  peerCount,
  pending,
  activePath,
  activeLanguage,
  caret,
}: StatusBarProps): React.ReactElement {
  const language = languageLabel(activeLanguage);
  return (
    <footer className="ws-statusbar" aria-live="polite">
      <div className="ws-statusbar-left">
        <span
          className={`ws-status-chip ws-status-${status}`}
          data-testid="statusbar-status"
          title={STATUS_LABEL[status]}
        >
          <span className="ws-status-dot" aria-hidden />
          {STATUS_LABEL[status]}
        </span>
        {role !== null && (
          <span className={`ws-status-role role-${role}`} data-testid="statusbar-role">
            {role}
          </span>
        )}
        <span className="ws-status-save" data-testid="statusbar-pending">
          {pending > 0 ? `${String(pending)} unsaved` : 'Saved'}
        </span>
        {peerCount > 0 && (
          <span className="ws-status-peers" data-testid="statusbar-peers">
            {peerCount} other{peerCount === 1 ? '' : 's'}
          </span>
        )}
      </div>
      <div className="ws-statusbar-right">
        {caret !== null && caret !== undefined && (
          <span className="ws-status-caret" data-testid="statusbar-caret">
            Ln {caret.line}, Col {caret.column}
          </span>
        )}
        {language !== null && (
          <span className="ws-status-language" data-testid="statusbar-language">
            {language}
          </span>
        )}
        {activePath !== null && (
          <span className="ws-status-path" data-testid="statusbar-path">
            {activePath}
          </span>
        )}
      </div>
    </footer>
  );
}
