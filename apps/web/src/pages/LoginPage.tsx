import { useState, type FormEvent } from 'react';

import { ApiError, api, type Me } from '../api/client.js';

/**
 * Sign in and sign up, on one form.
 *
 * Two separate pages would mean two places to keep the error handling honest, for a
 * form with three fields.
 */
export function LoginPage({ onSignedIn }: { onSignedIn: (me: Me) => void }): React.ReactElement {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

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
    <main className="centred">
      <form
        className="card"
        onSubmit={(event) => {
          void submit(event);
        }}
      >
        <h1>Tandem</h1>
        <p className="muted">Real-time collaborative editing on a hand-written CRDT.</p>

        {mode === 'register' && (
          <label>
            Name
            <input
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              autoComplete="name"
              required
              data-testid="name"
            />
          </label>
        )}

        <label>
          Email
          <input
            type="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            autoComplete="email"
            required
            data-testid="email"
          />
        </label>

        <label>
          Password
          <input
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            minLength={10}
            required
            data-testid="password"
          />
          {mode === 'register' && <small className="muted">At least 10 characters.</small>}
        </label>

        {error !== null && (
          <p className="error" role="alert" data-testid="error">
            {error}
          </p>
        )}

        <button type="submit" disabled={busy} data-testid="submit">
          {mode === 'login' ? 'Sign in' : 'Create account'}
        </button>

        <button
          type="button"
          className="link"
          data-testid="switch-mode"
          onClick={() => {
            setMode(mode === 'login' ? 'register' : 'login');
            setError(null);
          }}
        >
          {mode === 'login' ? 'Create an account instead' : 'I already have an account'}
        </button>
      </form>
    </main>
  );
}
