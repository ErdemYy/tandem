import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';

/**
 * Theme: light, dark, or follow the system preference.
 *
 * The effective theme (what the CSS sees) is always `light` or `dark`. The user's
 * *choice* can be `system`, which the provider resolves against
 * `prefers-color-scheme` — and re-resolves live when the system preference changes,
 * so a user who is on the `system` setting sees the switch happen without a reload.
 *
 * The provider writes `data-theme` on `<html>` the first render as well as every time
 * the effective theme changes. To avoid a flash on the very first paint, `index.html`
 * runs a tiny inline script that reads `localStorage` and sets the attribute before
 * React mounts — the provider then just picks up what is already there.
 */

export type ThemeChoice = 'system' | 'light' | 'dark';
export type EffectiveTheme = 'light' | 'dark';

const STORAGE_KEY = 'tandem.theme';

function readChoice(): ThemeChoice {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === 'light' || stored === 'dark' || stored === 'system') return stored;
  } catch {
    /* private browsing / storage disabled — default to system */
  }
  return 'system';
}

function resolveEffective(choice: ThemeChoice): EffectiveTheme {
  if (choice === 'system') {
    if (typeof window !== 'undefined' && 'matchMedia' in window) {
      return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
    return 'light';
  }
  return choice;
}

interface ThemeContextValue {
  readonly choice: ThemeChoice;
  readonly effective: EffectiveTheme;
  readonly setChoice: (next: ThemeChoice) => void;
}

const ThemeContext = createContext<ThemeContextValue>({
  choice: 'system',
  effective: 'light',
  setChoice: () => undefined,
});

export function ThemeProvider({ children }: { children: ReactNode }): React.ReactElement {
  const [choice, setChoiceState] = useState<ThemeChoice>(() => readChoice());
  const [effective, setEffective] = useState<EffectiveTheme>(() => resolveEffective(choice));

  // Apply the effective theme + persist the choice.
  useEffect(() => {
    const next = resolveEffective(choice);
    setEffective(next);
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem(STORAGE_KEY, choice);
    } catch {
      /* ignore */
    }
  }, [choice]);

  // Follow the system if that is what the user asked for.
  useEffect(() => {
    if (choice !== 'system') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (): void => {
      const next: EffectiveTheme = mq.matches ? 'dark' : 'light';
      setEffective(next);
      document.documentElement.dataset.theme = next;
    };
    mq.addEventListener('change', onChange);
    return () => {
      mq.removeEventListener('change', onChange);
    };
  }, [choice]);

  const setChoice = useCallback((next: ThemeChoice): void => {
    setChoiceState(next);
  }, []);

  const value = useMemo(() => ({ choice, effective, setChoice }), [choice, effective, setChoice]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  return useContext(ThemeContext);
}

/**
 * A three-way segmented toggle. Compact enough to sit in a header without shouting.
 */
export function ThemeToggle(): React.ReactElement {
  const { choice, setChoice } = useTheme();
  const options: { value: ThemeChoice; label: string; hint: string }[] = [
    { value: 'light', label: 'Light', hint: 'Light theme' },
    { value: 'system', label: 'Auto', hint: 'Follow the system setting' },
    { value: 'dark', label: 'Dark', hint: 'Dark theme' },
  ];
  return (
    <div className="theme-toggle" role="radiogroup" aria-label="Theme">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={choice === option.value}
          className={choice === option.value ? 'active' : ''}
          title={option.hint}
          onClick={() => {
            setChoice(option.value);
          }}
        >
          {option.value === 'light' && (
            <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden>
              <circle cx="10" cy="10" r="4" fill="currentColor" />
              <g stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                <line x1="10" y1="1.5" x2="10" y2="3.5" />
                <line x1="10" y1="16.5" x2="10" y2="18.5" />
                <line x1="1.5" y1="10" x2="3.5" y2="10" />
                <line x1="16.5" y1="10" x2="18.5" y2="10" />
                <line x1="3.9" y1="3.9" x2="5.3" y2="5.3" />
                <line x1="14.7" y1="14.7" x2="16.1" y2="16.1" />
                <line x1="3.9" y1="16.1" x2="5.3" y2="14.7" />
                <line x1="14.7" y1="5.3" x2="16.1" y2="3.9" />
              </g>
            </svg>
          )}
          {option.value === 'system' && (
            <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden>
              <rect
                x="2.5"
                y="4"
                width="15"
                height="10"
                rx="1.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
              />
              <line x1="6" y1="17" x2="14" y2="17" stroke="currentColor" strokeWidth="1.5" />
              <line x1="10" y1="14" x2="10" y2="17" stroke="currentColor" strokeWidth="1.5" />
            </svg>
          )}
          {option.value === 'dark' && (
            <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden>
              <path d="M14 3a7 7 0 1 0 3 12.7A6 6 0 0 1 14 3z" fill="currentColor" />
            </svg>
          )}
          <span>{option.label}</span>
        </button>
      ))}
    </div>
  );
}
