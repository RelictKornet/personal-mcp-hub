import { useEffect, useRef, useState } from 'react'
import type { AgentStep, HubState, MailChatMessage, MailRunDetail } from '@shared/types'
import { errorMessage } from '../util'

const SUGGESTIONS = [
  'What exactly did you do with this email?',
  'Undo what you did.',
  'Create a follow-up task for next week.'
]

/** "tasks_create_task" → "tasks create task" */
const toolLabel = (tool = ''): string => tool.replace(/[_-]+/g, ' ')

/** Pretty JSON when it is JSON, the text otherwise. */
function pretty(value = ''): string {
  try {
    return JSON.stringify(JSON.parse(value), null, 2)
  } catch {
    return value
  }
}

function Steps({ steps }: { steps: AgentStep[] }) {
  return (
    <ol className="steps">
      {steps.map((step, i) =>
        step.kind === 'text' ? (
          <li key={i} className="step note">{step.text}</li>
        ) : (
          <li key={i} className="step">
            <details>
              <summary>
                <span className={`dot ${step.output === undefined ? '' : step.isError ? 'bad' : 'ok'}`} />
                <span className="step-tool">{toolLabel(step.tool)}</span>
                {step.output === undefined && <span className="muted"> · running…</span>}
              </summary>
              <div className="step-io">
                <span className="io-label">Input</span>
                <pre>{pretty(step.input)}</pre>
                {step.output !== undefined && (
                  <>
                    <span className="io-label">Result</span>
                    <pre className={step.isError ? 'error' : undefined}>{pretty(step.output)}</pre>
                  </>
                )}
              </div>
            </details>
          </li>
        )
      )}
    </ol>
  )
}

function ChatMessage({ message }: { message: MailChatMessage }) {
  if (message.role === 'user') return <div className="bubble user">{message.text}</div>
  const tools = message.steps.filter((s) => s.kind === 'tool').length
  return (
    <div className="bubble agent">
      {message.steps.length > 0 && (
        <details className="bubble-steps" open={message.status === 'running'}>
          <summary className="muted">
            {tools} {tools === 1 ? 'step' : 'steps'}
          </summary>
          <Steps steps={message.steps} />
        </details>
      )}
      {message.status === 'running' ? (
        <p className="muted thinking">
          <span className="spinner small" /> Working…
        </p>
      ) : (
        <p className={message.status === 'error' ? 'error' : 'bubble-text'}>{message.text}</p>
      )}
    </div>
  )
}

export function RunDetail({ id, state, onBack }: { id: number; state: HubState; onBack: () => void }) {
  const [run, setRun] = useState<MailRunDetail | null | undefined>(undefined)
  const [draft, setDraft] = useState('')
  const [error, setError] = useState<string | null>(null)
  const chatEnd = useRef<HTMLDivElement>(null)

  // Refetch whenever the hub reports a change (new steps, chat replies).
  useEffect(() => {
    let current = true
    void window.hub.getMailRun(id).then((r) => current && setRun(r))
    return () => {
      current = false
    }
  }, [id, state])

  const chatLength = run?.chat.length ?? 0
  const lastSteps = run?.chat[chatLength - 1]?.steps.length ?? 0
  useEffect(() => {
    if (chatLength > 0) chatEnd.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [chatLength, lastSteps])

  const send = (text: string) => {
    const message = text.trim()
    if (!message || run?.chatBusy) return
    setDraft('')
    setError(null)
    window.hub.sendMailChat(id, message).catch((e) => {
      setError(errorMessage(e))
      setDraft(message)
    })
  }

  if (run === undefined) return null
  if (run === null) {
    return (
      <main className="app">
        <button className="btn small ghost back" onClick={onBack}>‹ Back</button>
        <p className="muted">This email is no longer in the history.</p>
      </main>
    )
  }

  const tools = run.steps.filter((s) => s.kind === 'tool').length

  return (
    <main className="app detail">
      <button className="btn small ghost back" onClick={onBack}>‹ Processed emails</button>

      <header className="detail-head">
        <h1>{run.subject}</h1>
        <p className="muted">
          {run.sender} · {new Date(run.startedAt).toLocaleString()}
          {run.costUsd !== null && ` · $${run.costUsd.toFixed(3)}`}
        </p>
      </header>

      <section className="panel">
        <h2>
          <span className={`dot ${run.status === 'done' ? 'ok' : run.status === 'error' ? 'bad' : ''}`} />
          Agent output
        </h2>
        {run.status === 'running' ? (
          <p className="muted thinking">
            <span className="spinner small" /> Working…
          </p>
        ) : (
          <p className={run.status === 'error' ? 'error' : 'output'}>{run.result || run.summary || 'Done.'}</p>
        )}
        {run.status === 'error' && run.email && (
          <button
            className="btn small"
            onClick={() => {
              setError(null)
              window.hub.retryMailRun(id).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
            }}
          >
            Process again
          </button>
        )}
      </section>

      <section className="panel">
        <h2>
          How it was processed <span className="muted count">{tools} {tools === 1 ? 'step' : 'steps'}</span>
        </h2>
        {run.steps.length === 0 ? (
          <p className="muted small-print">
            {run.email || run.status === 'running' ? 'The agent used no tools.' : 'Not recorded for emails processed before this version.'}
          </p>
        ) : (
          <Steps steps={run.steps} />
        )}
      </section>

      <section className="panel">
        <details className="email-details">
          <summary>
            <h2>Original email</h2>
          </summary>
          {run.email ? (
            <pre className="email-text">{run.email}</pre>
          ) : (
            <p className="muted small-print">Not saved for emails processed before this version.</p>
          )}
        </details>
      </section>

      <section className="panel chat">
        <h2>Chat with the agent</h2>
        <p className="muted small-print">
          The agent knows this email and what it did, and can use all your connected apps: ask questions, have it redo the
          email differently, change or delete what it created, or add follow-ups.
        </p>
        {run.chat.length > 0 && (
          <div className="messages">
            {run.chat.map((m) => (
              <ChatMessage key={m.id} message={m} />
            ))}
            <div ref={chatEnd} />
          </div>
        )}
        {run.chat.length === 0 && (
          <div className="suggestions">
            {SUGGESTIONS.map((s) => (
              <button key={s} className="chip" onClick={() => send(s)}>{s}</button>
            ))}
          </div>
        )}
        {error && <p className="error">{error}</p>}
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault()
            send(draft)
          }}
        >
          <textarea
            rows={2}
            value={draft}
            placeholder={run.chatBusy ? 'The agent is answering…' : 'Ask or tell the agent something… (Enter to send)'}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                send(draft)
              }
            }}
          />
          <button className="btn primary" disabled={!draft.trim() || run.chatBusy}>Send</button>
        </form>
      </section>
    </main>
  )
}
