import { useState } from 'react'
import type { ClaudeStatus, ServerStatus } from '@shared/types'
import { errorMessage, timeAgo } from '../util'

export function ClaudeSection({ claude, server }: { claude: ClaudeStatus; server: ServerStatus }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  const register = async () => {
    setBusy(true)
    setError(null)
    try {
      await window.hub.registerWithClaude()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  const copy = async () => {
    await window.hub.copyText(claude.setupCommand)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  const ok = claude.registered && !claude.registrationOutdated
  const status = !claude.registered
    ? 'Not registered'
    : claude.registrationOutdated
      ? 'Registered with an outdated address or token'
      : 'Registered for all projects'

  return (
    <section className="claude">
      <div className="claude-head">
        <div>
          <h2 className="section-title">Claude Code</h2>
          <p className="claude-status">
            <span className={`dot ${ok ? 'ok' : 'warn'}`} />
            {status}
            {claude.lastClient && (
              <span className="muted"> · last request {timeAgo(claude.lastClient.at)} from {claude.lastClient.name}</span>
            )}
          </p>
        </div>
        {claude.cliPath && !ok && (
          <button className="btn primary small" disabled={busy || !server.running} onClick={() => void register()}>
            {busy ? 'Registering…' : claude.registered ? 'Update registration' : 'Register automatically'}
          </button>
        )}
      </div>
      {error && <p className="error">{error}</p>}
      <div className="command">
        <code title={claude.setupCommand}>{claude.setupCommand.replace(/Bearer [0-9a-f]+/, 'Bearer ••••••••')}</code>
        <button className="btn small ghost" onClick={() => void copy()}>{copied ? 'Copied' : 'Copy'}</button>
      </div>
      <p className="muted small-print">
        {claude.cliPath ? 'Or run this command yourself. ' : 'Claude Code CLI not found. Run this command in a terminal. '}
        New Claude Code sessions pick up the server. The app must stay open (it keeps running when the window is closed).
      </p>
    </section>
  )
}
