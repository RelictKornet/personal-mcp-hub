import { useEffect, useState } from 'react'
import type { MailAgentChanges, MailAgentStatus, MailRun } from '@shared/types'
import { errorMessage, timeAgo, toggleMailDestination } from '../util'

const PAGE_SIZE = 10

/** All processed emails, searchable by keyword, 10 per page. */
function RunHistory({ agent, onOpen }: { agent: MailAgentStatus; onOpen: (id: number) => void }) {
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const [result, setResult] = useState<{ runs: MailRun[]; total: number } | null>(null)
  // Changes whenever an email starts or finishes, so the list refreshes then.
  const activity = agent.runs.map((r) => `${r.id}:${r.status}`).join(',')

  useEffect(() => {
    let current = true
    const timer = setTimeout(
      () => void window.hub.searchMailRuns(query, page, PAGE_SIZE).then((r) => current && setResult(r)),
      query ? 200 : 0
    )
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [query, page, activity])

  const pages = Math.max(1, Math.ceil((result?.total ?? 0) / PAGE_SIZE))
  // Stay in range when the result shrinks.
  useEffect(() => {
    if (page > pages) setPage(pages)
  }, [page, pages])

  const runs = result?.runs ?? []
  return (
    <>
      <div className="run-search">
        <input
          type="search"
          placeholder="Search by subject, sender, result or email text…"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setPage(1)
          }}
        />
        {result && (
          <span className="muted run-count">
            {result.total} {result.total === 1 ? 'email' : 'emails'}
          </span>
        )}
      </div>
      {result && runs.length === 0 ? (
        <p className="muted small-print">{query.trim() ? 'No processed emails match.' : 'No emails processed yet.'}</p>
      ) : (
        <ul className="runs">
          {runs.map((r) => (
            <li
              key={r.id}
              className="run clickable"
              role="button"
              tabIndex={0}
              title="Show email, steps and chat"
              onClick={() => onOpen(r.id)}
              onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onOpen(r.id))}
            >
              {r.status === 'running' ? <span className="spinner small" /> : <span className={`dot ${r.status === 'done' ? 'ok' : 'bad'}`} />}
              <div className="run-main">
                <div className="run-title">
                  <span className="run-subject">{r.subject}</span>
                  <span className="muted run-time" title={new Date(r.startedAt).toLocaleString()}>{timeAgo(r.startedAt)}</span>
                </div>
                <p className="muted run-sender">{r.sender}</p>
                <p className={r.status === 'error' ? 'error' : 'run-summary'}>
                  {r.status === 'running' ? 'Working…' : r.summary || 'Done.'}
                </p>
              </div>
              <span className="run-open" aria-hidden>›</span>
            </li>
          ))}
        </ul>
      )}
      {pages > 1 && (
        <nav className="pager">
          <button className="btn small ghost" disabled={page <= 1} onClick={() => setPage(page - 1)}>‹ Previous</button>
          <span className="muted">Page {page} of {pages}</span>
          <button className="btn small ghost" disabled={page >= pages} onClick={() => setPage(page + 1)}>Next ›</button>
        </nav>
      )}
    </>
  )
}

const MODELS = [
  { id: 'sonnet', label: 'Sonnet' },
  { id: 'haiku', label: 'Haiku (cheapest)' },
  { id: 'opus', label: 'Opus' },
  { id: '', label: 'Claude Code default' }
]

export function MailAgentSection({ agent, onOpenRun }: { agent: MailAgentStatus; onOpenRun: (id: number) => void }) {
  const [prompt, setPrompt] = useState(agent.prompt)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [token, setToken] = useState('')

  // Take over the saved prompt when it changes; unsaved edits stay otherwise.
  useEffect(() => setPrompt(agent.prompt), [agent.prompt])

  const act = async (label: string, action: () => Promise<void>) => {
    setBusy(label)
    setError(null)
    try {
      await action()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(null)
    }
  }

  const update = (changes: MailAgentChanges) => act('update', () => window.hub.updateMailAgent(changes))

  const save = () =>
    act('save', async () => {
      await window.hub.updateMailAgent({ prompt })
      setSaved(true)
      setTimeout(() => setSaved(false), 1500)
    })

  const toggleDestination = (id: string) => act('update', () => toggleMailDestination(agent, id))
  const abilities = agent.destinations.filter((d) => d.local)
  const apps = agent.destinations.filter((d) => !d.local && d.selected)

  return (
    <section className="mail">
      <div className="claude-head">
        <div>
          <h2 className="section-title">Email agent</h2>
          <p className="claude-status">
            <span className={`dot ${agent.enabled ? 'ok' : ''}`} />
            {agent.enabled ? 'On · new Apple Mail messages are handled by your instructions' : 'Off'}
            {agent.busy && <span className="muted"> · working{agent.queued > 0 ? `, ${agent.queued} waiting` : ''}…</span>}
          </p>
        </div>
        <button
          className={`btn small ${agent.enabled ? '' : 'primary'}`}
          disabled={busy !== null}
          onClick={() => void update({ enabled: !agent.enabled })}
        >
          {agent.enabled ? 'Turn off' : 'Turn on'}
        </button>
      </div>

      {agent.signedOut && (
        <div className="notice">
          <span>
            Claude Code is signed out, so emails can’t be processed. Sign in again (run <code>claude</code> in Terminal, then{' '}
            <code>/login</code>) or set a long-lived token under settings. Failed emails are processed again by themselves once it works.
          </span>
        </div>
      )}

      <details className="fold" open={!agent.scriptInstalled}>
        <summary>Instructions and settings</summary>
        {!agent.scriptInstalled && (
          <div className="notice mail-setup">
            <span>Install the Mail script once, then add a rule in Mail that runs it.</span>
            <button className="btn small" disabled={busy !== null} onClick={() => void act('install', () => window.hub.installMailScript())}>
              {busy === 'install' ? 'Installing…' : 'Install Mail script'}
            </button>
          </div>
        )}
        <p className="muted small-print">
          In Mail open Settings → Rules → Add Rule, choose which messages count, then set the action to{' '}
          <b>Run AppleScript</b> → <b>Personal MCP Hub</b>. Mail must be open for rules to run.
        </p>

        <label className="mail-field">
          Instructions for the agent
          <textarea value={prompt} rows={10} onChange={(e) => setPrompt(e.target.value)} />
        </label>
        <div className="mail-row">
          <button className="btn small ghost" disabled={prompt === agent.defaultPrompt} onClick={() => setPrompt(agent.defaultPrompt)}>
            Reset to default
          </button>
          <span className="spacer" />
          {saved && <span className="muted">Saved</span>}
          {prompt !== agent.prompt && <span className="muted">Unsaved changes</span>}
          <button className="btn small primary" disabled={prompt === agent.prompt || busy !== null} onClick={() => void save()}>
            {busy === 'save' ? 'Saving…' : 'Save'}
          </button>
        </div>

        <dl className="mail-settings">
          <dt>Allowed to</dt>
          <dd>
            {abilities.map((d) => (
              <label key={d.id} className="check">
                <input type="checkbox" checked={d.selected} disabled={busy !== null} onChange={() => void toggleDestination(d.id)} />
                <span>{d.name}</span>
              </label>
            ))}
          </dd>

          <dt>Apps</dt>
          <dd>
            <span className={apps.length ? '' : 'muted'}>{apps.length ? apps.map((d) => d.name).join(', ') : 'None yet'}</span>
            <span className="muted small-print">Set per account under “Email agent” on each integration: no access, read, write or both.</span>
          </dd>

          <dt>Files folder</dt>
          <dd>
            <span className="files-folder" title={agent.filesFolder}>{agent.filesFolder.replace(/^\/Users\/[^/]+/, '~')}</span>
            <button className="btn small ghost" disabled={busy !== null} onClick={() => void act('folder', () => window.hub.chooseFilesFolder())}>
              Change…
            </button>
            <button className="btn small ghost" disabled={busy !== null} onClick={() => void act('show', () => window.hub.showFilesFolder())}>
              Open
            </button>
          </dd>

          <dt>In Mail</dt>
          <dd>
            <label className="check">
              <input
                type="checkbox"
                checked={agent.markRead}
                disabled={busy !== null}
                onChange={() => void update({ markRead: !agent.markRead })}
              />
              <span>Mark processed emails as read, so only unprocessed ones keep the unread dot</span>
            </label>
          </dd>

          <dt>Claude sign-in</dt>
          <dd>
            <span className={agent.hasClaudeToken ? '' : 'muted'}>
              {agent.hasClaudeToken ? 'Long-lived token set' : 'Uses your Claude Code login'}
            </span>
            <input
              type="password"
              placeholder="Paste token from “claude setup-token”"
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
            <button
              className="btn small"
              disabled={busy !== null || !token.trim()}
              onClick={() => void act('token', async () => {
                await window.hub.setClaudeToken(token)
                setToken('')
              })}
            >
              Save
            </button>
            {agent.hasClaudeToken && (
              <button className="btn small ghost" disabled={busy !== null} onClick={() => void act('token', () => window.hub.setClaudeToken(''))}>
                Remove
              </button>
            )}
            <span className="muted small-print">
              Optional. A token from <code>claude setup-token</code> lasts a year, so the agent keeps working when the normal login runs out.
            </span>
          </dd>

          <dt>Model</dt>
          <dd>
            <select value={agent.model} disabled={busy !== null} onChange={(e) => void update({ model: e.target.value })}>
              {MODELS.map((m) => (
                <option key={m.id} value={m.id}>{m.label}</option>
              ))}
            </select>
          </dd>
        </dl>
      </details>

      {error && <p className="error">{error}</p>}

      <div className="mail-activity-head">
        <h3>Processed emails</h3>
        {agent.failedCount > 0 && (
          <button
            className="btn small"
            disabled={busy !== null}
            title="Processes every failed email again, oldest first"
            onClick={() => void act('retry', async () => void (await window.hub.retryFailedMailRuns()))}
          >
            {busy === 'retry' ? 'Queuing…' : `Retry failed (${agent.failedCount})`}
          </button>
        )}
        <button
          className="btn small"
          disabled={busy !== null}
          title="Runs the agent on the email selected in Mail, even when the agent is off"
          onClick={() => void act('test', () => window.hub.processSelectedEmail())}
        >
          {busy === 'test' ? 'Reading Mail…' : 'Process selected email'}
        </button>
      </div>
      <RunHistory agent={agent} onOpen={onOpenRun} />
    </section>
  )
}
