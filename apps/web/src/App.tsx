import { useEffect, useState } from 'react';

import { api, type Me } from './api/client.js';
import { DocumentListPage } from './pages/DocumentListPage.js';
import { EditorPage } from './pages/EditorPage.js';
import { LoginPage } from './pages/LoginPage.js';
import { WorkspacePage } from './pages/WorkspacePage.js';
import { navigate, parseRoute, type Route } from './routing.js';
import { ThemeProvider } from './theme/theme.js';

/**
 * Session and routing.
 *
 * The session is resolved once by asking the server who we are — the cookie is
 * httpOnly, so the page cannot inspect it and has no business guessing.
 */
export function App(): React.ReactElement {
  return (
    <ThemeProvider>
      <AppInner />
    </ThemeProvider>
  );
}

function AppInner(): React.ReactElement {
  const [me, setMe] = useState<Me | null>(null);
  const [checked, setChecked] = useState(false);
  const [route, setRoute] = useState<Route>(() => parseRoute(location.pathname));

  useEffect(() => {
    const onPop = (): void => {
      setRoute(parseRoute(location.pathname));
    };
    addEventListener('popstate', onPop);
    return () => {
      removeEventListener('popstate', onPop);
    };
  }, []);

  useEffect(() => {
    void api
      .me()
      .then(setMe)
      .catch(() => setMe(null))
      .finally(() => {
        setChecked(true);
      });
  }, []);

  // Redeeming a share link is a side effect of visiting its URL, once signed in.
  useEffect(() => {
    if (me === null) return;
    if (route.name === 'join') {
      void api
        .acceptShareLink(route.token)
        .then((accepted) => {
          navigate({ name: 'document', id: accepted.documentId });
        })
        .catch(() => {
          navigate({ name: 'list' });
        });
      return;
    }
    if (route.name === 'join-workspace') {
      void api
        .acceptWorkspaceShareLink(route.token)
        .then((accepted) => {
          navigate({ name: 'workspace', id: accepted.workspaceId, fileId: null });
        })
        .catch(() => {
          navigate({ name: 'list' });
        });
    }
  }, [me, route]);

  if (!checked) {
    return <main className="centred" />;
  }

  if (me === null) {
    // Signing in keeps whatever route was asked for, so a share link survives the
    // detour through the login form.
    return <LoginPage onSignedIn={setMe} />;
  }

  switch (route.name) {
    case 'document':
      return <EditorPage docId={route.id} me={me} />;
    case 'workspace':
      return <WorkspacePage workspaceId={route.id} initialFileId={route.fileId} me={me} />;
    case 'join':
    case 'join-workspace':
      return (
        <main className="centred">
          <p className="muted">Opening the shared link…</p>
        </main>
      );
    case 'list':
      return (
        <DocumentListPage
          me={me}
          onSignedOut={() => {
            setMe(null);
            navigate({ name: 'list' });
          }}
        />
      );
  }
}
