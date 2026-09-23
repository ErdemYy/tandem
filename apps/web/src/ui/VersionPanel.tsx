import { useCallback, useEffect, useState } from 'react';

import { ApiError, api, type VersionSummary } from '../api/client.js';

/**
 * Version history.
 *
 * Restoring does not rewind anything: the panel hands the old text back to the editor,
 * which turns it into an ordinary edit. That is why a restore merges with whatever a
 * colleague is typing at the same moment instead of discarding it.
 */
export function VersionPanel({
  documentId,
  canEdit,
  onRestore,
  onClose,
}: {
  documentId: string;
  canEdit: boolean;
  onRestore: (text: string) => void;
  onClose: () => void;
}): React.ReactElement {
  const [versions, setVersions] = useState<VersionSummary[] | null>(null);
  const [label, setLabel] = useState('');
  const [preview, setPreview] = useState<{ id: string; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setVersions(await api.listVersions(documentId));
    } catch {
      setError('could not load the history');
    }
  }, [documentId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
    };
    addEventListener('keydown', onKey);
    return () => {
      removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  async function save(): Promise<void> {
    setError(null);
    try {
      await api.createVersion(documentId, label.trim() === '' ? 'Untitled version' : label.trim());
      setLabel('');
      await refresh();
    } catch (problem) {
      setError(problem instanceof ApiError ? problem.message : 'could not save a version');
    }
  }

  async function show(id: string): Promise<void> {
    setError(null);
    try {
      const version = await api.getVersion(documentId, id);
      setPreview({ id, text: version.text });
    } catch {
      setError('could not load that version');
    }
  }

  return (
    <div
      className="overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="card" role="dialog" aria-label="Version history" data-testid="version-panel">
        <h2>Version history</h2>

        {canEdit && (
          <div className="version-save-row">
            <input
              placeholder="Name this version"
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              data-testid="version-label"
            />
            <button
              type="button"
              className="primary"
              onClick={() => {
                void save();
              }}
              data-testid="save-version"
            >
              Save
            </button>
          </div>
        )}

        {error !== null && (
          <p className="error" role="alert">
            {error}
          </p>
        )}

        {versions === null && <p className="muted">Loading…</p>}
        {versions?.length === 0 && (
          <p className="muted" data-testid="no-versions">
            No versions saved yet. Save one to remember this state.
          </p>
        )}

        {versions !== null && versions.length > 0 && (
          <>
            <div className="share-section-label">Saved versions</div>
            <ul className="versions" data-testid="versions">
              {versions.map((version) => (
                <li key={version.id}>
                  <div className="version-info">
                    <span>{version.label ?? 'Automatic'}</span>
                    <span className="muted">
                      {new Date(version.createdAt).toLocaleString()}
                      {version.createdBy === null ? '' : ` · ${version.createdBy}`}
                    </span>
                  </div>
                  <button
                    type="button"
                    className={preview?.id === version.id ? 'secondary is-active' : 'secondary'}
                    onClick={() => {
                      void show(version.id);
                    }}
                  >
                    Preview
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}

        {preview !== null && (
          <>
            <pre className="preview" data-testid="version-preview">
              {preview.text}
            </pre>
            {canEdit && (
              <div className="dialog-footer version-footer">
                <button
                  type="button"
                  className="link"
                  onClick={onClose}
                  data-testid="close-versions"
                >
                  Close
                </button>
                <button
                  type="button"
                  className="primary"
                  data-testid="restore-version"
                  onClick={() => {
                    onRestore(preview.text);
                    onClose();
                  }}
                >
                  Restore this version
                </button>
              </div>
            )}
          </>
        )}

        {preview === null && (
          <div className="dialog-footer">
            <button type="button" className="link" onClick={onClose} data-testid="close-versions">
              Close
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
