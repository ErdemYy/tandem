/**
 * The Extensions view — placeholder.
 *
 * Extensions in Tandem would mean CodeMirror language packs or CRDT-aware
 * plugins; both are static today (bundled at build time). The panel says
 * so instead of pretending to be a marketplace.
 */

export function ExtensionsPanel(): React.ReactElement {
  const bundled = [
    { name: 'TypeScript & TSX', description: 'lang-javascript · typescript + jsx' },
    { name: 'JavaScript & JSX', description: 'lang-javascript · jsx' },
    { name: 'JSON', description: 'lang-json' },
    { name: 'CSS', description: 'lang-css' },
    { name: 'HTML', description: 'lang-html' },
    { name: 'Markdown', description: 'lang-markdown' },
  ];
  return (
    <aside className="ws-sidepanel" aria-label="Extensions">
      <header className="ws-sidepanel-head">
        <span className="ws-sidepanel-title">Extensions</span>
      </header>
      <div className="ws-placeholder">
        <div className="ws-placeholder-badge">Built-in</div>
        <p className="ws-placeholder-lead">Language packs bundled with this build.</p>
        <ul className="ws-extension-list">
          {bundled.map((ext) => (
            <li key={ext.name} className="ws-extension-row">
              <span className="ws-extension-name">{ext.name}</span>
              <span className="ws-extension-desc muted">{ext.description}</span>
            </li>
          ))}
        </ul>
        <p className="ws-placeholder-body muted">
          A pluggable marketplace lands in a future slice.
        </p>
      </div>
    </aside>
  );
}
