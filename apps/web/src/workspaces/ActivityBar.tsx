/**
 * The vertical activity bar down the left edge, VS Code / Antigravity shape.
 *
 * A real view switcher: click on Explorer / Search / Source Control / Run
 * or Extensions to swap what the sidebar shows. Each view is wired to a
 * real panel component (see `SearchPanel`, `SourceControlPanel`,
 * `RunDebugPanel`, `ExtensionsPanel`) — no dim placeholder icons anymore.
 */

export type ActivityView = 'explorer' | 'search' | 'scm' | 'run' | 'extensions';

export interface ActivityBarProps {
  readonly active: ActivityView;
  readonly onSelect: (view: ActivityView) => void;
}

interface Item {
  readonly view: ActivityView;
  readonly label: string;
  readonly icon: React.ReactElement;
}

export function ActivityBar({ active, onSelect }: ActivityBarProps): React.ReactElement {
  const items: Item[] = [
    { view: 'explorer', label: 'Explorer', icon: <ExplorerIcon /> },
    { view: 'search', label: 'Search', icon: <SearchIcon /> },
    { view: 'scm', label: 'Source control', icon: <BranchIcon /> },
    { view: 'run', label: 'Run and debug', icon: <DebugIcon /> },
    { view: 'extensions', label: 'Extensions', icon: <ExtensionsIcon /> },
  ];

  return (
    <nav className="ws-activitybar" aria-label="Activity bar">
      {items.map((item) => {
        const isActive = item.view === active;
        return (
          <button
            key={item.view}
            type="button"
            className={`ws-activitybar-item${isActive ? ' ws-activitybar-item-active' : ''}`}
            title={item.label}
            aria-label={item.label}
            aria-pressed={isActive}
            data-testid={`activity-${item.view}`}
            onClick={() => {
              onSelect(item.view);
            }}
          >
            {item.icon}
          </button>
        );
      })}
    </nav>
  );
}

function ExplorerIcon(): React.ReactElement {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden>
      <path
        d="M3 5.5a1 1 0 0 1 1-1h4l2 2h9a1 1 0 0 1 1 1V18a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5.5z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function SearchIcon(): React.ReactElement {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden>
      <circle cx="10.5" cy="10.5" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path d="M15 15l4 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

function BranchIcon(): React.ReactElement {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden>
      <circle cx="7" cy="6" r="2" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="7" cy="18" r="2" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="17" cy="12" r="2" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path
        d="M7 8v8M9 6h4a4 4 0 0 1 4 4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}

function DebugIcon(): React.ReactElement {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden>
      <rect
        x="7"
        y="7"
        width="10"
        height="12"
        rx="5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      <path
        d="M12 5v2M3 12h4M17 12h4M4 8l3 2M20 8l-3 2M4 16l3-2M20 16l-3-2"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}

function ExtensionsIcon(): React.ReactElement {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden>
      <path
        d="M6 4h5v4a2 2 0 1 0 2 0V4h5v5h-4a2 2 0 1 0 0 2h4v9h-5v-4a2 2 0 1 0-2 0v4H6V4z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
    </svg>
  );
}
