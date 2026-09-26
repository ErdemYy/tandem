import { useState } from 'react';

import type { FileSummary } from '@tandem/crdt';

/**
 * The folder-by-folder trail between the tab bar and the editor.
 *
 * Reads the active file's path, splits it on `/`, and renders each segment
 * with a chevron between. Each folder segment is a hover-highlighted button
 * (labels only for now — there is no "go to folder" concept in a flat file
 * tree yet, so a click does nothing beyond the affordance); the leaf is
 * the file itself, prefixed with the same coloured file-type tile the
 * Explorer draws. A small copy button on the right copies the full path.
 * When no file is open the row is empty rather than absent, so the strip
 * has a consistent height and the editor below does not jump.
 */

export interface BreadcrumbsProps {
  readonly file: FileSummary | null;
}

export function Breadcrumbs({ file }: BreadcrumbsProps): React.ReactElement {
  const [copied, setCopied] = useState(false);

  if (file === null) {
    return <div className="ws-breadcrumbs ws-breadcrumbs-empty" aria-hidden />;
  }
  const segments = file.path.split('/').filter((s) => s.length > 0);

  function copyPath(): void {
    if (file === null) return;
    navigator.clipboard.writeText(file.path).then(
      () => {
        setCopied(true);
        window.setTimeout(() => {
          setCopied(false);
        }, 1500);
      },
      () => {
        /* Clipboard denied (insecure origin, revoked permission): silently
         * skip; the visible path is still selectable for a manual copy. */
      },
    );
  }

  return (
    <nav className="ws-breadcrumbs" aria-label="File path">
      <div className="ws-breadcrumbs-trail">
        {segments.map((segment, index) => {
          const isLast = index === segments.length - 1;
          return (
            <span key={index} className="ws-breadcrumbs-item">
              {index > 0 && <ChevronRight />}
              {isLast ? (
                <span className="ws-breadcrumbs-file" data-testid="breadcrumb-file">
                  <FileTypeDot path={file.path} language={file.language} />
                  <span>{segment}</span>
                </span>
              ) : (
                <button
                  type="button"
                  className="ws-breadcrumbs-folder"
                  title={segment}
                  data-testid={`breadcrumb-folder-${index}`}
                >
                  {segment}
                </button>
              )}
            </span>
          );
        })}
      </div>
      <button
        type="button"
        className={`ws-breadcrumbs-copy${copied ? ' is-copied' : ''}`}
        onClick={copyPath}
        title={copied ? 'Copied' : 'Copy path'}
        aria-label="Copy file path"
        data-testid="breadcrumb-copy"
      >
        {copied ? (
          <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden>
            <path
              d="M3 8l3 3 7-7"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        ) : (
          <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden>
            <rect
              x="4"
              y="4"
              width="8"
              height="9"
              rx="1"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinejoin="round"
            />
            <path
              d="M6 4V2.5A0.5 0.5 0 0 1 6.5 2h6a0.5 0.5 0 0 1 0.5 0.5v8a0.5 0.5 0 0 1-0.5 0.5H12"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinejoin="round"
            />
          </svg>
        )}
      </button>
    </nav>
  );
}

/**
 * Tiny colour tile matching the Explorer's file icon — same resolution
 * table, rendered smaller so it sits inside a text line. Duplicated
 * intentionally, not shared: the two use-sites size and pad differently,
 * and coupling them would drag a component through the shell for a
 * three-property visual detail.
 */
function FileTypeDot({
  path,
  language,
}: {
  path: string;
  language: string | null;
}): React.ReactElement {
  const spec = resolveTileColor(path, language);
  if (spec === null) {
    return (
      <span className="ws-breadcrumbs-file-tile ws-breadcrumbs-file-tile-generic" aria-hidden />
    );
  }
  return (
    <span
      className="ws-breadcrumbs-file-tile"
      style={{ background: spec.bg }}
      aria-hidden
    />
  );
}

function resolveTileColor(
  path: string,
  language: string | null,
): { readonly bg: string } | null {
  const ext = (() => {
    const idx = path.lastIndexOf('.');
    if (idx < 0) return '';
    return path.slice(idx + 1).toLowerCase();
  })();
  const key = language ?? ext;
  return TILE_COLORS[key] ?? TILE_COLORS[ext] ?? null;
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
  scss: { bg: '#cc6699' },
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
