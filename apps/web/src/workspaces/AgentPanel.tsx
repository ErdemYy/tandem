import { useState } from 'react';

/**
 * The right-hand agent panel — VS Code / Antigravity's "Copilot Chat" slot.
 *
 * Visual-only for now. Tandem's AI slice lands in a later phase (see the
 * project plan's MVP-sonrası list); this component gives the shell the
 * right shape today, with a clear "not connected yet" state so nobody
 * mistakes the empty conversation area for a broken chat. When real
 * inference lands, `onSend` gets a body and the disabled banner comes off.
 */

export interface AgentPanelProps {
  readonly workspaceTitle: string;
  readonly onClose: () => void;
}

interface Message {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly text: string;
}

export function AgentPanel({ workspaceTitle, onClose }: AgentPanelProps): React.ReactElement {
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState('');

  function send(): void {
    const trimmed = draft.trim();
    if (trimmed.length === 0) return;
    // A local echo so the shape of a real chat is visible. Wire this to the
    // AI slice's client when it lands; the queue is intentionally on this
    // component so replacing it does not touch the surrounding layout.
    setMessages((current) => [
      ...current,
      { id: crypto.randomUUID(), role: 'user', text: trimmed },
      {
        id: crypto.randomUUID(),
        role: 'assistant',
        text: "Agent is not wired up yet — this is a preview of the shell. A real Claude backend lands in a future slice.",
      },
    ]);
    setDraft('');
  }

  return (
    <aside className="ws-agent" aria-label="Agent">
      <header className="ws-agent-head">
        <div className="ws-agent-title">
          <AgentBadge />
          <span>{workspaceTitle || 'Agent'}</span>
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
              <line x1="8" y1="3" x2="8" y2="13" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              <line x1="3" y1="8" x2="13" y2="8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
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
              <path d="M8 5v3l2 1.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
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

      <div className="ws-agent-banner" role="status">
        <WarnIcon />
        <span>Agent backend not connected — preview mode.</span>
      </div>

      <div className="ws-agent-body">
        {messages.length === 0 ? (
          <div className="ws-agent-empty">
            <p>{workspaceTitle || 'Agent'}</p>
            <p className="muted">Ask a question about the file you have open, or type a command.</p>
          </div>
        ) : (
          <ol className="ws-agent-thread" role="log" aria-live="polite">
            {messages.map((message) => (
              <li key={message.id} className={`ws-agent-msg ws-agent-msg-${message.role}`}>
                <div className="ws-agent-msg-role">
                  {message.role === 'user' ? 'You' : 'Agent'}
                </div>
                <div className="ws-agent-msg-body">{message.text}</div>
              </li>
            ))}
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
              send();
            }
          }}
        />
        <div className="ws-agent-composer-row">
          <button type="button" className="ws-agent-model" disabled title="Model picker (coming soon)">
            claude-opus-4-7 · high
            <ChevronDown />
          </button>
          <button
            type="button"
            className="ws-agent-send"
            onClick={send}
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

function AgentBadge(): React.ReactElement {
  return (
    <span className="ws-agent-badge" aria-hidden>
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
