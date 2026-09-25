import { useCallback, useEffect, useState } from 'react';

import {
  ApiError,
  api,
  type WorkspaceVersion,
  type WorkspaceVersionFile,
  type WorkspaceVersionSummary,
} from '../api/client.js';

/**
 * Saved versions of a workspace.
 *
 * A version is a full-workspace snapshot the server writes on demand (see
 * `POST /workspaces/:id/versions`). Two things happen in this panel: the
 * writer creates a labelled version, and any reader browses previous ones and
 * previews their files.
 *
 * A version can also be **restored into the active tab** — one file at a time,
 * on purpose. The full-workspace restore path needs a server-side write of the
 * snapshot back into `workspace_files` (ADR-0017 does not yet describe that
 * write), so this v0 lets the reader compare and pull individual files across
 * without touching the CRDT algorithm or the wire protocol. `Restore into
 * "<path>"` sends a delete-and-insert as an ordinary local edit, so peers see
 * the change through the same update stream as any typed edit and history is
 * preserved instead of being replaced by a black-box restore op.
 */

export interface RestoreTarget {
  readonly fileId: string;
  readonly path: string;
}

export interface VersionPanelProps {
  readonly workspaceId: string;
  readonly canEdit: boolean;
  /**
   * The file currently open in the editor. When a preview file in a version
   * matches this id, restoring is offered; otherwise the reader can preview
   * but not restore in a single click. `null` when no file is active.
   */
  readonly activeTarget: RestoreTarget | null;
  readonly onRestore: (fileId: string, text: string) => void;
  readonly onClose: () => void;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} kB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

export function VersionPanel({
  workspaceId,
  canEdit,
  activeTarget,
  onRestore,
  onClose,
}: VersionPanelProps): React.ReactElement {
  const [versions, setVersions] = useState<WorkspaceVersionSummary[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<WorkspaceVersion | null>(null);
  const [detailFileId, setDetailFileId] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await api.listWorkspaceVersions(workspaceId);
      setVersions(next);
    } catch {
      setError('could not load versions');
    }
  }, [workspaceId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (selectedId === null) {
      setDetail(null);
      setDetailFileId(null);
      return;
    }
    let cancelled = false;
    void api
      .getWorkspaceVersion(workspaceId, selectedId)
      .then((next) => {
        if (cancelled) return;
        setDetail(next);
        setDetailFileId(next.snapshot.files[0]?.fileId ?? null);
      })
      .catch(() => {
        if (cancelled) return;
        setError('could not load that version');
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, selectedId]);

  async function submit(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const trimmed = label.trim();
      await api.createWorkspaceVersion(workspaceId, trimmed === '' ? null : trimmed);
      setLabel('');
      await refresh();
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : 'could not save the version');
    } finally {
      setBusy(false);
    }
  }

  const detailFile: WorkspaceVersionFile | null =
    detail === null || detailFileId === null
      ? null
      : (detail.snapshot.files.find((file) => file.fileId === detailFileId) ?? null);

  const canRestoreDetailFile =
    canEdit &&
    detailFile !== null &&
    activeTarget !== null &&
    activeTarget.fileId === detailFile.fileId;

  return (
    <aside className="ws-side-panel" data-testid="version-panel" aria-label="Versions">
      <header className="ws-side-panel-head">
        <h2>Versions</h2>
        <button
          type="button"
          className="icon-btn ghost"
          onClick={onClose}
          data-testid="close-versions"
          aria-label="Close versions"
        >
          ×
        </button>
      </header>

      {error !== null && (
        <p className="ws-side-panel-error" role="alert">
          {error}
        </p>
      )}

      {canEdit && (
        <form
          className="ws-version-create"
          data-testid="version-create"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <input
            type="text"
            value={label}
            onChange={(event) => {
              setLabel(event.target.value);
            }}
            placeholder="Label (optional)"
            aria-label="Version label"
            data-testid="version-label"
            maxLength={120}
          />
          <div className="ws-side-panel-row">
            <button
              type="submit"
              className="icon-btn accent"
              disabled={busy}
              data-testid="version-save"
            >
              Save version
            </button>
          </div>
        </form>
      )}

      {versions === null && <p className="muted ws-side-panel-note">Loading…</p>}
      {versions !== null && versions.length === 0 && (
        <p className="muted ws-side-panel-note" data-testid="versions-empty">
          No versions yet. Save one to snapshot the workspace as it is now.
        </p>
      )}

      <ul className="ws-version-list">
        {(versions ?? []).map((version) => (
          <li
            key={version.id}
            className={`ws-version${version.id === selectedId ? ' ws-version-selected' : ''}`}
            data-testid={`version-${version.id}`}
            onClick={() => {
              setSelectedId(version.id === selectedId ? null : version.id);
            }}
          >
            <span
              className={`ws-version-label${version.label === null ? ' is-unlabeled' : ''}`}
              data-testid={`version-label-${version.id}`}
            >
              {version.label ?? 'Untitled snapshot'}
            </span>
            <div className="ws-version-meta">
              <span>{formatDate(version.createdAt)}</span>
              <span className="ws-version-meta-size">{formatSize(version.size)}</span>
            </div>
          </li>
        ))}
      </ul>

      {detail !== null && (
        <section className="ws-version-detail" data-testid="version-detail">
          <h3>Files ({detail.snapshot.files.length})</h3>
          <ul className="ws-version-file-list">
            {detail.snapshot.files.map((file) => (
              <li key={file.fileId}>
                <button
                  type="button"
                  className={`ws-version-file${file.fileId === detailFileId ? ' ws-version-file-selected' : ''}`}
                  onClick={() => {
                    setDetailFileId(file.fileId);
                  }}
                  data-testid={`version-file-${file.fileId}`}
                >
                  <span className="ws-version-file-path">{file.path}</span>
                  <span className="ws-version-file-size">{formatSize(file.text.length)}</span>
                </button>
              </li>
            ))}
          </ul>

          {detailFile !== null && (
            <>
              <h3>{detailFile.path}</h3>
              <pre className="ws-version-preview" data-testid="version-preview">
                {detailFile.text}
              </pre>
              <div className="ws-version-actions">
                {canRestoreDetailFile ? (
                  <button
                    type="button"
                    className="icon-btn accent"
                    data-testid="version-restore"
                    onClick={() => {
                      const target = activeTarget;
                      if (target === null) return;
                      const ok = confirm(
                        `Replace "${target.path}" with this version's content? This is an ordinary edit that other people will see.`,
                      );
                      if (!ok) return;
                      onRestore(detailFile.fileId, detailFile.text);
                    }}
                  >
                    Restore into &quot;{activeTarget?.path ?? ''}&quot;
                  </button>
                ) : (
                  <span className="muted" style={{ fontSize: 11 }}>
                    Open this file in a tab to restore it.
                  </span>
                )}
              </div>
            </>
          )}
        </section>
      )}
    </aside>
  );
}
