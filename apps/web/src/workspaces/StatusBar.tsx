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
}

const STATUS_LABEL: Record<ConnectionStatus, string> = {
  connecting: 'Connecting…',
  synced: 'Connected',
  offline: 'Offline',
};

export function StatusBar({
  status,
  role,
  peerCount,
  pending,
  activePath,
}: StatusBarProps): React.ReactElement {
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
        {activePath !== null && (
          <span className="ws-status-path" data-testid="statusbar-path">
            {activePath}
          </span>
        )}
      </div>
    </footer>
  );
}
