import { useEffect, useRef, useState } from 'react';

import { api } from '../api/client.js';

/**
 * The right-hand agent panel — VS Code / Antigravity's "Copilot Chat" slot.
 *
 * Talks to `POST /agent/stream` on the server, which forwards to the
 * Anthropic API and streams tokens back as SSE frames. When the deployment
 * has no `ANTHROPIC_API_KEY` (single-instance dev, a preview build), the
 * `/agent/status` probe answers `{enabled: false}` and the panel keeps
 * its yellow preview banner and mock echo — every part of the shell stays
 * usable without a key.
 */

export interface AgentPanelProps {
  readonly workspaceId: string;
  readonly workspaceTitle: string;
  /** The path of the file currently open in the editor, if any. Sent with
   *  every request so the model has grounding. */
  readonly activeFilePath: string | null;
  /** The text of the current file (optional). Bounded server-side. */
  readonly activeFileText: string | null;
  readonly onClose: () => void;
}

interface Message {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly text: string;
}

/** Prompt suggestions shown in the empty state — one click drops the text
 *  into the composer. Keeps the "what can I ask?" answer visible instead of
 *  a blank rectangle. */
const SUGGESTED_PROMPTS: readonly string[] = [
  'Explain the file I have open',
  'Suggest a refactor for the selected code',
  'Write tests for this module',
  'Summarise recent changes in this workspace',
];

/** Millisecond delay used to fake a "thinking" state when the server has no
 *  key configured, so the mock reply does not appear instantly. */
const MOCK_TYPING_MS = 500;

/** Bound the file-context we ship to the model. Anything past this and we
 *  send a note-only excerpt instead of the whole file. Matches the server's
 *  own zod cap. */
const MAX_FILE_CONTEXT = 40_000;

export function AgentPanel({
  workspaceId,
  workspaceTitle,
  activeFilePath,
  activeFileText,
  onClose,
}: AgentPanelProps): React.ReactElement {
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState('');
  const [typing, setTyping] = useState(false);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [modelId, setModelId] = useState('claude-opus-4-7');
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Probe the server on mount. `enabled === null` means "still deciding" —
  // the composer stays interactive so a slow probe doesn't block the reader.
  useEffect(() => {
    let cancelled = false;
    void api.agentStatus().then(
      (status) => {
        if (cancelled) return;
        setEnabled(status.enabled);
        setModelId(status.model);
      },
      () => {
        if (cancelled) return;
        setEnabled(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  // Cancel any in-flight stream when the panel unmounts, so the server
  // aborts its upstream call rather than talking to nobody.
  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    [],
  );

  // Auto-scroll to bottom whenever the thread grows or the typing indicator
  // toggles, so the last message stays in view without the reader chasing it.
  useEffect(() => {
    const node = scrollRef.current;
    if (node === null) return;
    node.scrollTop = node.scrollHeight;
  }, [messages, typing]);

  function submit(text: string): void {
    const trimmed = text.trim();
    if (trimmed.length === 0) return;
    const userMsg: Message = { id: crypto.randomUUID(), role: 'user', text: trimmed };
    setMessages((current) => [...current, userMsg]);
    setDraft('');
    setTyping(true);

    if (enabled === false) {
      // Preview mode: no key on the deployment. Keep the mock echo so the
      // panel shape stays usable in local dev.
      window.setTimeout(() => {
        setMessages((current) => [
          ...current,
          {
            id: crypto.randomUUID(),
            role: 'assistant',
            text: "Agent isn't wired up on this deployment — set ANTHROPIC_API_KEY to enable real chat.",
          },
        ]);
        setTyping(false);
      }, MOCK_TYPING_MS);
      return;
    }

    // Real streaming path. Assemble the message history from the state we
    // just updated (React batches, so read from an inline copy) and open
    // a fresh assistant bubble that grows token by token.
    const history = [...messages, userMsg].map((message) => ({
      role: message.role,
      content: message.text,
    }));
    const assistantId = crypto.randomUUID();
    setMessages((current) => [...current, { id: assistantId, role: 'assistant', text: '' }]);
    setTyping(false);

    const abort = new AbortController();
    abortRef.current?.abort();
    abortRef.current = abort;

    const fileContext =
      activeFileText === null || activeFileText.length === 0
        ? null
        : activeFileText.length > MAX_FILE_CONTEXT
          ? `${activeFileText.slice(0, MAX_FILE_CONTEXT)}\n\n…truncated at ${String(MAX_FILE_CONTEXT)} characters.`
          : activeFileText;

    void api
      .streamAgent(
        {
          workspaceId,
          filePath: activeFilePath,
          fileContext,
          messages: history,
        },
        {
          onDelta: (delta) => {
            setMessages((current) =>
              current.map((message) =>
                message.id === assistantId ? { ...message, text: message.text + delta } : message,
              ),
            );
          },
          onError: (message) => {
            setMessages((current) =>
              current.map((existing) =>
                existing.id === assistantId
                  ? { ...existing, text: existing.text + `\n\n_${message}_` }
                  : existing,
              ),
            );
          },
        },
        abort.signal,
      )
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === 'AbortError') return;
        setMessages((current) =>
          current.map((existing) =>
            existing.id === assistantId
              ? { ...existing, text: existing.text + '\n\n_Request failed._' }
              : existing,
          ),
        );
      })
      .finally(() => {
        if (abortRef.current === abort) abortRef.current = null;
      });
  }

  return (
    <aside className="ws-agent" aria-label="Agent">
      <header className="ws-agent-head">
        <div className="ws-agent-title">
          <AgentBadge />
          <span>Agent</span>
          {enabled === false && (
            <span className="ws-agent-status" aria-hidden>
              preview
            </span>
          )}
        </div>
        <div className="ws-agent-head-actions">
          <button
            type="button"
            className="icon-btn ghost"
            title="New chat (coming soon)"
            aria-label="New chat"
            disabled
          >
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden>
              <line
                x1="8"
                y1="3"
                x2="8"
                y2="13"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
              <line
                x1="3"
                y1="8"
                x2="13"
                y2="8"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
            </svg>
          </button>
          <button
            type="button"
            className="icon-btn ghost"
            title="History (coming soon)"
            aria-label="History"
            disabled
          >
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden>
              <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
              <path
                d="M8 5v3l2 1.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
              />
            </svg>
          </button>
          <button
            type="button"
            className="icon-btn ghost"
            title="Close agent panel"
            aria-label="Close agent panel"
            onClick={onClose}
          >
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden>
              <path
                d="M4 4l8 8M12 4l-8 8"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>
      </header>

      {enabled === false && (
        <div className="ws-agent-banner" role="status">
          <WarnIcon />
          <span>Agent backend not connected — preview mode.</span>
        </div>
      )}

      <div className="ws-agent-body" ref={scrollRef}>
        {messages.length === 0 && !typing ? (
          <div className="ws-agent-empty">
            <div className="ws-agent-empty-hero">
              <div className="ws-agent-empty-mark" aria-hidden>
                <svg viewBox="0 0 24 24" width="20" height="20">
                  <path
                    d="M12 2l3 6 6 1-4.5 4 1 6L12 16l-5.5 3 1-6L3 9l6-1 3-6z"
                    fill="currentColor"
                  />
                </svg>
              </div>
              <p className="ws-agent-empty-title">Ask about {workspaceTitle || 'this workspace'}</p>
              <p className="ws-agent-empty-sub">
                Explain a file, refactor a selection, or write a test. Cmd/Ctrl + Enter to send.
              </p>
            </div>
            <ul className="ws-agent-suggestions">
              {SUGGESTED_PROMPTS.map((prompt) => (
                <li key={prompt}>
                  <button
                    type="button"
                    className="ws-agent-suggestion"
                    onClick={() => {
                      setDraft(prompt);
                    }}
                    data-testid="agent-suggestion"
                  >
                    <span className="ws-agent-suggestion-icon" aria-hidden>
                      <svg viewBox="0 0 16 16" width="12" height="12">
                        <path
                          d="M4 8h8M8 4l4 4-4 4"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.6"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </span>
                    <span>{prompt}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <ol className="ws-agent-thread" role="log" aria-live="polite">
            {messages.map((message) => (
              <li key={message.id} className={`ws-agent-msg ws-agent-msg-${message.role}`}>
                {message.role === 'assistant' && (
                  <span className="ws-agent-msg-avatar" aria-hidden>
                    <AgentBadge inline />
                  </span>
                )}
                <div className="ws-agent-msg-content">
                  <div className="ws-agent-msg-role">
                    {message.role === 'user' ? 'You' : 'Agent'}
                  </div>
                  <div className="ws-agent-msg-body">{message.text}</div>
                </div>
              </li>
            ))}
            {typing && (
              <li className="ws-agent-msg ws-agent-msg-assistant" aria-label="Agent is typing">
                <span className="ws-agent-msg-avatar" aria-hidden>
                  <AgentBadge inline />
                </span>
                <div className="ws-agent-msg-content">
                  <div className="ws-agent-msg-role">Agent</div>
                  <div className="ws-agent-typing" aria-hidden>
                    <span />
                    <span />
                    <span />
                  </div>
                </div>
              </li>
            )}
          </ol>
        )}
      </div>

      <footer className="ws-agent-composer">
        <textarea
          className="ws-agent-input"
          value={draft}
          placeholder="Ask anything, @ to mention, / for actions"
          aria-label="Message the agent"
          rows={3}
          onChange={(event) => {
            setDraft(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              submit(draft);
            }
          }}
        />
        <div className="ws-agent-composer-row">
          <div className="ws-agent-composer-left">
            <button
              type="button"
              className="ws-agent-attach"
              disabled
              title="Attach file (coming soon)"
              aria-label="Attach file"
            >
              <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden>
                <path
                  d="M11 6l-4.5 4.5a2 2 0 0 0 2.8 2.8L14 8.5a3.5 3.5 0 0 0-5-5L4 8.5a5 5 0 0 0 7 7"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
            <button
              type="button"
              className="ws-agent-model"
              disabled
              title="Model picker (coming soon)"
            >
              {modelId} · high
              <ChevronDown />
            </button>
          </div>
          <button
            type="button"
            className="ws-agent-send"
            onClick={() => {
              submit(draft);
            }}
            disabled={draft.trim().length === 0}
            title="Send (⌘/Ctrl+Enter)"
          >
            <SendIcon />
          </button>
        </div>
      </footer>
    </aside>
  );
}

function AgentBadge({ inline = false }: { inline?: boolean } = {}): React.ReactElement {
  return (
    <span
      className={inline ? 'ws-agent-badge ws-agent-badge-inline' : 'ws-agent-badge'}
      aria-hidden
    >
      <svg viewBox="0 0 20 20" width="12" height="12">
        <path
          d="M10 2l2.5 5.5L18 10l-5.5 2.5L10 18l-2.5-5.5L2 10l5.5-2.5L10 2z"
          fill="currentColor"
        />
      </svg>
    </span>
  );
}

function WarnIcon(): React.ReactElement {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden>
      <path
        d="M8 1.5l7 12H1l7-12z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path d="M8 6v3.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <circle cx="8" cy="11.5" r="0.7" fill="currentColor" />
    </svg>
  );
}

function ChevronDown(): React.ReactElement {
  return (
    <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden>
      <path
        d="M3 4.5l3 3 3-3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function SendIcon(): React.ReactElement {
  return (
    <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden>
      <path
        d="M3 10l14-6-4 15-3-5-7-4z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
    </svg>
  );
}
