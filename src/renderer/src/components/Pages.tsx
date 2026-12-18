import { useState } from 'react'
import type { AccountInfo, HubState, IntegrationInfo } from '@shared/types'
import { errorMessage, timeAgo } from '../util'
import { AppIcon } from './AppIcon'
import { IntegrationCard } from './IntegrationCard'
import { DeleteButton, NameForm, NavRow, PageHead } from './Nav'
import { TodoList } from './TodoList'

/**
 * Processes every unread email in Mail's inbox not handled on this Mac yet, even while the agent is off:
 * for when the automatic agent on another device stopped.
 */
function ScanUnreadButton({ scanning }: { scanning: boolean }) {
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null)
  const working = busy || scanning
  const scan = async () => {
    setBusy(true)
    setNote(null)
    try {
      const queued = await window.hub.scanUnreadEmails()
      setNote({ text: queued ? `Processing ${plural(queued, 'unread email')}…` : 'No unread emails left to process.' })
    } catch (error) {
      setNote({ text: errorMessage(error), error: true })
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <button
        className="btn small"
        disabled={working}
        title="Checks Mail and processes every unread inbox email not handled yet, even when the email agent is off"
        onClick={() => void scan()}
      >
        {working ? 'Scanning Mail…' : 'Scan unread emails'}
      </button>
      {note && <p className={`scan-note ${note.error ? 'error' : 'muted'}`}>{note.text}</p>}
    </>
  )
}

/**
 * Moves the whole setup to another Mac: one password-encrypted file with entities, accounts, sign-ins,
 * settings, email history and private additions. Nothing of it is in the app's code.
 */
function SetupSection() {
  const [mode, setMode] = useState<'export' | 'import' | null>(null)
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null)
  const close = () => (setMode(null), setPassword(''))
  const run = async () => {
    if (password.length < 8) return setNote({ text: 'Use a password of at least 8 characters.', error: true })
    setBusy(true)
    setNote(null)
    try {
      if (mode === 'export') {
        const file = await window.hub.exportSetup(password)
        if (file) setNote({ text: `Saved to ${file}. Keep it private: it holds your sign-ins.` })
      } else if (await window.hub.importSetup(password)) {
        setNote({ text: 'Imported. The hub restarts…' })
      }
      close()
    } catch (error) {
      setNote({ text: errorMessage(error), error: true })
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <div className="section-head spaced">
        <h2>Setup</h2>
        {!mode && (
          <span className="inline-note">
            <button className="btn small ghost" onClick={() => (setNote(null), setMode('import'))}>Import…</button>
            <button className="btn small" onClick={() => (setNote(null), setMode('export'))}>Export…</button>
          </span>
        )}
      </div>
      <p className="muted setup-help">
        Your setup stays on this Mac. To use it on another Mac, export it here and import the file there.
      </p>
      {mode && (
        <form
          className="name-form"
          onSubmit={(e) => {
            e.preventDefault()
            void run()
          }}
        >
          <div className="name-row">
            <input
              autoFocus
              type="password"
              value={password}
              placeholder={mode === 'export' ? 'Choose a password for the file' : 'Password of the setup file'}
              onChange={(e) => setPassword(e.target.value)}
              onKeyDown={(e) => e.key === 'Escape' && (e.stopPropagation(), close())}
            />
            <button className="btn small primary" disabled={busy || !password}>
              {busy ? 'Working…' : mode === 'export' ? 'Export' : 'Choose file…'}
            </button>
            <button type="button" className="btn small ghost" onClick={close}>Cancel</button>
          </div>
        </form>
      )}
      {note && <p className={`setup-help ${note.error ? 'error' : 'muted'}`}>{note.text}</p>}
    </>
  )
}

/** Accounts of every integration, with their integration. */
const allAccounts = (state: HubState): { account: AccountInfo; integration: IntegrationInfo }[] =>
  state.integrations.flatMap((integration) => integration.accounts.map((account) => ({ account, integration })))

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

/** App names, e.g. "Google Tasks, Notion". */
const appNames = (items: { integration: IntegrationInfo }[]): string => [...new Set(items.map((i) => i.integration.name))].join(', ')

export function HomePage({
  state,
  onOpenEntity,
  onOpenMail,
  onOpenClaude,
  onAddIntegration
}: {
  state: HubState
  onOpenEntity: (id: string) => void
  onOpenMail: () => void
  onOpenClaude: () => void
  /** Opens the add dialog for an entity. */
  onAddIntegration: (entityId: string) => void
}) {
  const [creating, setCreating] = useState(false)
  const accounts = allAccounts(state)
  const unfiled = accounts.filter((a) => !a.account.entityId || !state.entities.some((e) => e.id === a.account.entityId))
  const claudeOk = state.claude.registered && !state.claude.registrationOutdated

  return (
    <>
      <TodoList
        state={state}
        onCreateEntity={() => setCreating(true)}
        onAddIntegration={onAddIntegration}
        onOpenClaude={onOpenClaude}
      />
      <div className="section-head">
        <h2>Entities</h2>
        {!creating && <button className="btn primary small" onClick={() => setCreating(true)}>New entity</button>}
      </div>
      {creating && (
        <div className="panel-tight">
          <NameForm
            placeholder="Name, e.g. Work, University, Private…"
            submitLabel="Create"
            onSubmit={async (name) => onOpenEntity((await window.hub.createEntity(name)).id)}
            onCancel={() => setCreating(false)}
          />
        </div>
      )}
      {state.entities.length === 0 && !creating ? (
        <div className="empty">
          <p>No entities yet.</p>
          <p className="muted">Create one for each company, project or part of your life, then add its apps.</p>
        </div>
      ) : (
        <ul className="nav-list">
          {state.entities.map((entity) => {
            const items = accounts.filter((a) => a.account.entityId === entity.id)
            return (
              <NavRow
                key={entity.id}
                icon={<AppIcon name={entity.name} size={34} />}
                title={entity.name}
                meta={items.length ? `${plural(items.length, 'integration')} · ${appNames(items)}` : 'No integrations yet'}
                onClick={() => onOpenEntity(entity.id)}
              />
            )
          })}
          {unfiled.length > 0 && (
            <NavRow
              icon={<AppIcon name="?" size={34} />}
              title="Not filed"
              meta={`${plural(unfiled.length, 'integration')} · ${appNames(unfiled)}`}
              onClick={() => onOpenEntity('')}
            />
          )}
        </ul>
      )}

      <div className="section-head spaced wrap">
        <h2>Automation</h2>
        <ScanUnreadButton scanning={state.mailAgent.scanning} />
      </div>
      <ul className="nav-list">
        <NavRow
          icon={<span className={`dot ${state.mailAgent.enabled ? 'ok' : ''}`} />}
          title="Email agent"
          meta={[
            state.mailAgent.enabled ? 'On' : 'Off',
            state.mailAgent.busy && 'working…',
            state.mailAgent.queued > 0 && `${state.mailAgent.queued} queued`,
            state.mailAgent.runs[0] && `last email ${timeAgo(state.mailAgent.runs[0].startedAt)}`
          ]
            .filter(Boolean)
            .join(' · ')}
          onClick={onOpenMail}
        />
        <NavRow
          icon={<span className={`dot ${claudeOk ? 'ok' : 'warn'}`} />}
          title="Claude Code"
          meta={claudeOk ? 'Registered for all projects' : 'Not set up'}
          onClick={onOpenClaude}
        />
      </ul>

      <SetupSection />
    </>
  )
}

export function EntityPage({
  state,
  entityId,
  onBack,
  onAdd
}: {
  state: HubState
  /** "" for accounts not filed under any entity. */
  entityId: string
  onBack: () => void
  /** Opens the add dialog for this entity, optionally for one app. */
  onAdd: (integration: IntegrationInfo | null) => void
}) {
  const [renaming, setRenaming] = useState(false)
  const entity = state.entities.find((e) => e.id === entityId)
  const filed = (a: AccountInfo) => (entityId ? a.entityId === entityId : !a.entityId || !state.entities.some((e) => e.id === a.entityId))
  const integrations = state.integrations
    .map((i) => ({ ...i, accounts: i.accounts.filter(filed) }))
    .filter((i) => i.accounts.length > 0)
  const count = integrations.reduce((n, i) => n + i.accounts.length, 0)
  if (entityId && !entity) return <PageHead back="Entities" onBack={onBack} title="Entity not found" />

  return (
    <>
      <PageHead
        back="Entities"
        onBack={onBack}
        title={entity?.name ?? 'Not filed'}
        subtitle={plural(count, 'integration')}
        actions={
          entity &&
          !renaming && (
            <>
              <button className="btn small ghost" onClick={() => setRenaming(true)}>Rename</button>
              <DeleteButton
                label="Delete"
                onDelete={async () => {
                  await window.hub.deleteEntity(entity.id)
                  onBack()
                }}
              />
              <button className="btn primary small" onClick={() => onAdd(null)}>Add integration</button>
            </>
          )
        }
      />
      {entity && renaming && (
        <div className="panel-tight">
          <NameForm
            initial={entity.name}
            placeholder="Entity name"
            submitLabel="Save"
            onSubmit={(name) => window.hub.renameEntity(entity.id, name)}
            onCancel={() => setRenaming(false)}
          />
        </div>
      )}

      {integrations.length === 0 ? (
        <div className="empty">
          <p>No integrations yet.</p>
          {entity && (
            <p className="muted">
              Add the apps {entity.name} uses: Google Calendar, Tasks, Sheets, Drive, Notion or a local folder. Then
              choose what each one is used as.
            </p>
          )}
        </div>
      ) : (
        <>
          <p className="muted small-print page-note">
            Choose what each integration is used as (several at once is fine) and what Claude and the email agent may do with it.
          </p>
          <div className="cards">
            {integrations.map((integration) => (
              <IntegrationCard
                key={integration.id}
                integration={integration}
                state={state}
                onAddAccount={entity ? () => onAdd(integration) : undefined}
              />
            ))}
          </div>
        </>
      )}
    </>
  )
}
