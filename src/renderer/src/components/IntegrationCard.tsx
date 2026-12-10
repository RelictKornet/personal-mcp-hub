import { useState } from 'react'
import type { AccountInfo, HubState, IntegrationInfo } from '@shared/types'
import { errorMessage } from '../util'
import { AppIcon } from './AppIcon'
import { AccountSettingsPanel } from './AccountSettings'
import { AccessSelect } from './AccessSelect'
import { CategoryPicker } from './CategoryPicker'

function AccountRow({
  account,
  integration,
  state
}: {
  account: AccountInfo
  integration: IntegrationInfo
  state: HubState
}) {
  const canReconnect = integration.canReconnect
  const [mode, setMode] = useState<'view' | 'remove' | 'move' | 'settings'>('view')
  const [entityId, setEntityId] = useState(account.entityId ?? state.entities[0]?.id ?? '')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const act = async (label: string, action: () => Promise<void>) => {
    setBusy(label)
    setError(null)
    try {
      await action()
      setMode('view')
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(null)
    }
  }

  const reset = () => {
    setMode('view')
    setEntityId(account.entityId ?? state.entities[0]?.id ?? '')
    setError(null)
  }

  return (
    <li className="account">
      <div className="account-main">
        <span className="identity-main">{account.identity}</span>
        {integration.settings
          .filter((d) => d.kind !== 'local-path' && account.settings.values[d.key])
          .map((d) => {
            const kind = account.settings.values[`${d.key}Kind`]
            return (
              <span key={d.key} className="tag" title={d.label}>
                {kind === 'file' ? '📄 ' : kind === 'folder' ? '📁 ' : ''}
                {account.settings.values[`${d.key}Name`] || account.settings.values[d.key]}
              </span>
            )
          })}
      </div>

      {mode === 'view' && (
        <div className="account-actions">
          {account.error && canReconnect && (
            <button className="btn small" disabled={busy !== null} onClick={() => void act('reconnect', () => window.hub.reconnectAccount(account.id))}>
              {busy === 'reconnect' ? 'Reconnecting…' : 'Reconnect'}
            </button>
          )}
          <button className="btn small ghost" onClick={() => setMode('settings')}>Settings</button>
          <button className="btn small ghost" onClick={() => setMode('move')}>Move</button>
          <button className="btn small ghost danger" onClick={() => setMode('remove')}>Remove</button>
        </div>
      )}
      {mode === 'move' && (
        <form
          className="move-form"
          onSubmit={(e) => {
            e.preventDefault()
            void act('move', () => window.hub.moveAccount(account.id, { entityId, categoryIds: account.categoryIds }))
          }}
        >
          <span className="muted">Move to</span>
          <select value={entityId} onChange={(e) => setEntityId(e.target.value)} aria-label="Entity">
            {state.entities.map((en) => (
              <option key={en.id} value={en.id}>{en.name}</option>
            ))}
          </select>
          <button className="btn small primary" disabled={busy !== null || !entityId || entityId === account.entityId}>Move</button>
          <button type="button" className="btn small ghost" onClick={reset}>Cancel</button>
        </form>
      )}
      {mode === 'remove' && (
        <div className="account-actions">
          <span className="muted">Remove?</span>
          <button className="btn small danger-solid" disabled={busy !== null} onClick={() => void act('remove', () => window.hub.removeAccount(account.id))}>
            {busy === 'remove' ? 'Removing…' : 'Remove'}
          </button>
          <button className="btn small ghost" onClick={reset}>Cancel</button>
        </div>
      )}
      {mode === 'settings' && <AccountSettingsPanel account={account} defs={integration.settings} onClose={reset} />}
      {mode !== 'move' && (
        <div className="account-roles full">
          {account.entityId && (
            <CategoryPicker
              categories={state.categories}
              value={account.categoryIds}
              disabled={busy !== null}
              onChange={(ids) => void act('categories', () => window.hub.moveAccount(account.id, { entityId: account.entityId!, categoryIds: ids }))}
            />
          )}
          <div className="access-group">
            <AccessSelect
              label="Claude"
              title="What Claude Code in the terminal (and other MCP clients) may do with this account"
              value={account.settings.claudeAccess}
              disabled={busy !== null}
              onChange={(claudeAccess) => void act('access', () => window.hub.updateAccountSettings(account.id, { claudeAccess }))}
            />
            <AccessSelect
              label="Email agent"
              title="What the email agent may do with this account"
              value={account.settings.agentAccess}
              disabled={busy !== null}
              onChange={(agentAccess) => void act('access', () => window.hub.updateAccountSettings(account.id, { agentAccess }))}
            />
          </div>
        </div>
      )}
      {(error ?? account.error) && <p className="error full">{error ?? account.error}</p>}
    </li>
  )
}

export function IntegrationCard({
  integration,
  state,
  onAddAccount
}: {
  integration: IntegrationInfo
  state: HubState
  onAddAccount?: () => void
}) {
  const { accounts, toolCount } = integration
  const meta = [
    integration.source === 'Built in' ? integration.publisher : `${integration.source} · ${integration.publisher}`,
    `${accounts.length} ${accounts.length === 1 ? 'account' : 'accounts'}`,
    toolCount === null ? 'connecting…' : `${toolCount} tools`
  ]
  return (
    <section className="card">
      <div className="card-head">
        <AppIcon name={integration.name} />
        <div className="card-title">
          <h3>{integration.name}</h3>
          <p className="muted">{meta.join(' · ')}</p>
        </div>
        {onAddAccount && <button className="btn small" onClick={onAddAccount}>Add account</button>}
      </div>
      <ul className="accounts">
        {accounts.map((account) => (
          <AccountRow key={account.id} account={account} integration={integration} state={state} />
        ))}
      </ul>
    </section>
  )
}
