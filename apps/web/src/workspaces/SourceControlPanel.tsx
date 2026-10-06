import type { FileSummary } from '@tandem/crdt';

/**
 * The Source Control view.
 *
 * Tandem is a collaborative editor on top of a CRDT — not a Git repository.
 * We do not have branches, commits or a diff base to show; every change is
 * already durable and every peer already has it. Rather than fake a Git
 * panel, this view says so and lists two Tandem-specific concepts that
 * live in the same slot mentally: unsynced ops still buffered in the
 * client (`pending`), and how many files are currently in the workspace.
 *
 * When a real Git or CRDT-history view lands (see PROJECT_PLAN "MVP
 * sonrası"), it slots in here.
 */

export interface SourceControlPanelProps {
  readonly files: readonly FileSummary[];
  readonly pending: number;
  readonly onOpenVersions: () => void;
}

export function SourceControlPanel({
  files,
  pending,
  onOpenVersions,
}: SourceControlPanelProps): React.ReactElement {
  return (
    <aside className="ws-sidepanel" aria-label="Source control">
      <header className="ws-sidepanel-head">
        <span className="ws-sidepanel-title">Source Control</span>
      </header>

      <div className="ws-scm-body">
        <div className="ws-scm-card">
          <div className="ws-scm-card-head">
            <span className="ws-scm-dot" data-color={pending > 0 ? 'warn' : 'ok'} aria-hidden />
            <span className="ws-scm-card-title">Sync</span>
          </div>
          <p className="ws-scm-card-line">
            {pending === 0
              ? 'All edits acknowledged by the server.'
              : `${String(pending)} local op${pending === 1 ? '' : 's'} waiting on ack.`}
          </p>
        </div>

        <div className="ws-scm-card">
          <div className="ws-scm-card-head">
            <span className="ws-scm-dot" data-color="accent" aria-hidden />
            <span className="ws-scm-card-title">Workspace</span>
          </div>
          <p className="ws-scm-card-line">
            {files.length} file{files.length === 1 ? '' : 's'} in this workspace.
          </p>
        </div>

        <div className="ws-scm-card">
          <div className="ws-scm-card-head">
            <span className="ws-scm-dot" data-color="accent" aria-hidden />
            <span className="ws-scm-card-title">Versions</span>
          </div>
          <p className="ws-scm-card-line">Take a snapshot to restore later.</p>
          <button type="button" className="ws-scm-btn" onClick={onOpenVersions}>
            Open versions panel
          </button>
        </div>

        <p className="ws-sidepanel-note muted">
          Tandem is CRDT-based; there is no Git branch or diff base here. A history view lands in a
          future slice.
        </p>
      </div>
    </aside>
  );
}
