import { PROTOCOL_VERSION } from '@tandem/protocol';

/**
 * Phase 0 placeholder. The CodeMirror 6 binding and the `sync/` layer arrive in
 * Phase 2; this only proves the workspace wiring works end to end — the web app
 * really does import the shared protocol package.
 */
export function App(): React.ReactElement {
  return (
    <main>
      <h1>Tandem</h1>
      <p>Real-time collaborative text editor on a custom sequence CRDT.</p>
      <p>Protocol version {PROTOCOL_VERSION} — editor arrives in Phase 2.</p>
    </main>
  );
}
