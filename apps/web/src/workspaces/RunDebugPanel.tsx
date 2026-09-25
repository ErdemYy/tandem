/**
 * The Run & Debug view — placeholder for now.
 *
 * A collaborative text editor has no notion of "running" a program; the
 * concept lands with a Compute slice we have not scoped yet. Drawing the
 * panel keeps the activity bar honest: the icon has a home, even when
 * that home is a coming-soon card.
 */

export function RunDebugPanel(): React.ReactElement {
  return (
    <aside className="ws-sidepanel" aria-label="Run and debug">
      <header className="ws-sidepanel-head">
        <span className="ws-sidepanel-title">Run and Debug</span>
      </header>
      <div className="ws-placeholder">
        <div className="ws-placeholder-badge">Coming soon</div>
        <p className="ws-placeholder-lead">Run a task from this workspace.</p>
        <p className="ws-placeholder-body muted">
          Tandem does not yet execute code. When it does, this pane will let
          you pick a task (build, test, dev server), watch its output and
          attach a debugger to the running process.
        </p>
      </div>
    </aside>
  );
}
