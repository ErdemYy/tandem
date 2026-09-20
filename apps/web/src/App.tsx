import { EditorPage } from './pages/EditorPage.js';

/**
 * Phase 2 has no accounts and no document list, so the document id comes from the URL
 * and anyone with the link edits it. Phase 3 puts real documents and membership behind
 * this, and the routing gets a router.
 */
function docIdFromLocation(): string {
  const fromPath = location.pathname.replace(/^\/+|\/+$/g, '');
  if (fromPath.length > 0) return decodeURIComponent(fromPath);
  return 'scratch';
}

export function App(): React.ReactElement {
  return <EditorPage docId={docIdFromLocation()} />;
}
