import type { FileSummary } from '@tandem/crdt';

/**
 * The folder-by-folder trail between the tab bar and the editor.
 *
 * Reads the active file's path, splits it on `/`, and renders each segment
 * with a chevron between. Each folder segment is dumb (labels only — no
 * "go to folder" concept in a flat file tree); the leaf is the file itself.
 * When no file is open the row is empty rather than absent, so the strip
 * has a consistent height and the editor below does not jump.
 */

export interface BreadcrumbsProps {
  readonly file: FileSummary | null;
}

export function Breadcrumbs({ file }: BreadcrumbsProps): React.ReactElement {
  if (file === null) {
    return <div className="ws-breadcrumbs ws-breadcrumbs-empty" aria-hidden />;
  }
  const segments = file.path.split('/').filter((s) => s.length > 0);
  return (
    <nav className="ws-breadcrumbs" aria-label="File path">
      {segments.map((segment, index) => {
        const isLast = index === segments.length - 1;
        return (
          <span key={index} className="ws-breadcrumbs-item">
            {index > 0 && <ChevronRight />}
            <span
              className={
                isLast ? 'ws-breadcrumbs-file' : 'ws-breadcrumbs-folder'
              }
              data-testid={isLast ? 'breadcrumb-file' : undefined}
            >
              {segment}
            </span>
          </span>
        );
      })}
    </nav>
  );
}

function ChevronRight(): React.ReactElement {
  return (
    <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden className="ws-breadcrumbs-sep">
      <path
        d="M4 2l4 4-4 4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
