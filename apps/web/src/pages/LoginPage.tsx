import { Suspense, lazy, useState, type FormEvent } from 'react';

import { ApiError, api, type Me } from '../api/client.js';

function EyeIcon({ open }: { open: boolean }): React.ReactElement {
  return (
    <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden>
      {open ? (
        <>
          <path
            d="M2 10c2-3.5 4.8-5.5 8-5.5s6 2 8 5.5c-2 3.5-4.8 5.5-8 5.5s-6-2-8-5.5z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <circle cx="10" cy="10" r="2.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </>
      ) : (
        <>
          <path
            d="M3 10c1.7-3 4.3-4.7 7-4.7M17 10c-1.7 3-4.3 4.7-7 4.7M6 6l8 8"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      )}
    </svg>
  );
}

// The 3D scene is only used on this page; splitting it out keeps three.js off the
// editor bundle. `Suspense` supplies a low-cost fallback so the layout doesn't jump
// while the chunk arrives.
const Scene = lazy(() => import('../landing/Scene.js'));

/**
 * The unauthenticated surface: a landing hero on the left, a sign-in form on the right.
 *
 * There is no separate marketing page. Everything a first-time visitor needs — what
 * this project is, why it exists, how to get in — lives on one screen. The form keeps
 * its previous behaviour (sign in / sign up on one control), only the frame around it
 * is new.
 */
export function LoginPage({ onSignedIn }: { onSignedIn: (me: Me) => void }): React.ReactElement {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const me =
        mode === 'login'
          ? await api.login(email, password)
          : await api.register(email, password, displayName);
      onSignedIn(me);
    } catch (problem) {
      setError(problem instanceof ApiError ? problem.message : 'something went wrong');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="landing">
      <section className="landing-hero" aria-labelledby="landing-title">
        <div className="landing-copy">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true" />
            <span className="brand-word">Tandem</span>
          </div>
          <h1 id="landing-title">
            Real-time editing,
            <br />
            built from first principles.
          </h1>
          <p className="tagline">
            A collaborative text editor on a hand-written sequence CRDT. Several writers, no central
            arbiter, works offline, converges every time.
          </p>
          <ul className="features">
            <li>
              <span className="feature-dot" aria-hidden />
              <div>
                <strong>Own algorithm.</strong> RGA, one element per UTF-16 unit, tested against a
                reference implementation.
              </div>
            </li>
            <li>
              <span className="feature-dot" aria-hidden />
              <div>
                <strong>Runs offline.</strong> The tab is a full replica. Close the laptop
                mid-sentence, reopen tomorrow, the work merges.
              </div>
            </li>
            <li>
              <span className="feature-dot" aria-hidden />
              <div>
                <strong>Runs as a cluster.</strong> Three instances behind a load balancer, with
                anti-entropy for the moments the message bus drops something.
              </div>
            </li>
          </ul>
        </div>
        <Suspense fallback={<div className="landing-scene landing-scene-fallback" aria-hidden />}>
          <Scene />
        </Suspense>
      </section>

      <section className="landing-form" aria-label="Sign in">
        <form
          className="auth-card"
          onSubmit={(event) => {
            void submit(event);
          }}
        >
          <header className="auth-header">
            <h2>{mode === 'login' ? 'Welcome back' : 'Create your account'}</h2>
            <p className="muted">
              {mode === 'login'
                ? 'Sign in to your documents and pick up where you left off.'
                : 'A few details and you can create your first document.'}
            </p>
          </header>

          {mode === 'register' && (
            <label className="field">
              <span className="field-label">Name</span>
              <input
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                autoComplete="name"
                required
                data-testid="name"
              />
            </label>
          )}

          <label className="field">
            <span className="field-label">Email</span>
            <input
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              autoComplete="email"
              required
              data-testid="email"
            />
          </label>

          <label className="field">
            <span className="field-label">Password</span>
            <span className="auth-password-wrap">
              <input
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                minLength={10}
                required
                data-testid="password"
              />
              <button
                type="button"
                className="auth-password-toggle"
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                aria-pressed={showPassword}
                data-testid="password-toggle"
                onClick={() => {
                  setShowPassword((current) => !current);
                }}
              >
                <EyeIcon open={showPassword} />
              </button>
            </span>
            {mode === 'register' && <small className="muted">At least 10 characters.</small>}
          </label>

          {error !== null && (
            <p className="error" role="alert" data-testid="error">
              <span className="auth-error-mark" aria-hidden>
                <svg viewBox="0 0 16 16" width="12" height="12">
                  <circle
                    cx="8"
                    cy="8"
                    r="6.5"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.4"
                  />
                  <path
                    d="M8 4v5M8 11.5v0.5"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                  />
                </svg>
              </span>
              {error}
            </p>
          )}

          <button type="submit" className="primary" disabled={busy} data-testid="submit">
            {busy ? (
              <>
                <span className="auth-spinner" aria-hidden />
                Working…
              </>
            ) : mode === 'login' ? (
              'Sign in'
            ) : (
              'Create account'
            )}
          </button>

          <button
            type="button"
            className="link switch"
            data-testid="switch-mode"
            onClick={() => {
              setMode(mode === 'login' ? 'register' : 'login');
              setError(null);
            }}
          >
            {mode === 'login' ? 'Create an account instead' : 'I already have an account'}
          </button>
        </form>
      </section>
    </main>
  );
}
