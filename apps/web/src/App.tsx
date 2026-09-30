import { lazy, Suspense, useEffect, useState } from 'react';

import { api, type Me } from './api/client.js';
import { navigate, parseRoute, type Route } from './routing.js';
import { ThemeProvider } from './theme/theme.js';

// Route-level code splitting. The login page and the dashboard are small on their own,
// but the workspace pulls in CodeMirror and every language pack, and a signed-out user
// on the login screen has no reason to download that until they open a workspace. The
// three chunks are independent, so navigating between them is a network fetch on first
// visit and cached thereafter.
const LoginPage = lazy(() =>
  import('./pages/LoginPage.js').then((m) => ({ default: m.LoginPage })),
);
const DashboardPage = lazy(() =>
  import('./pages/DashboardPage.js').then((m) => ({ default: m.DashboardPage })),
);
const WorkspacePage = lazy(() =>
  import('./pages/WorkspacePage.js').then((m) => ({ default: m.WorkspacePage })),
);

// Empty placeholder while a page chunk is in flight — the app shell already painted
// the theme and the centred layout, so this is just the pause before content arrives.
const pageFallback = <main className="centred" />;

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
    if (me === null || route.name !== 'join') return;
    void api
      .acceptShareLink(route.token)
      .then((accepted) => {
        navigate({ name: 'workspace', id: accepted.workspaceId, fileId: null });
      })
      .catch(() => {
        navigate({ name: 'list' });
      });
  }, [me, route]);

  if (!checked) {
    return <main className="centred" />;
  }

  if (me === null) {
    // Signing in keeps whatever route was asked for, so a share link survives the
    // detour through the login form.
    return (
      <Suspense fallback={pageFallback}>
        <LoginPage onSignedIn={setMe} />
      </Suspense>
    );
  }

  return <Suspense fallback={pageFallback}>{renderRoute(route, me, setMe)}</Suspense>;
}

function renderRoute(
  route: Route,
  me: Me,
  setMe: (m: Me | null) => void,
): React.ReactElement {
  switch (route.name) {
    case 'workspace':
      return <WorkspacePage workspaceId={route.id} initialFileId={route.fileId} me={me} />;
    case 'join':
      return (
        <main className="centred">
          <p className="muted">Opening the shared link…</p>
        </main>
      );
    case 'list':
      return (
        <DashboardPage
          me={me}
          onSignedOut={() => {
            setMe(null);
            navigate({ name: 'list' });
          }}
        />
      );
  }
}
