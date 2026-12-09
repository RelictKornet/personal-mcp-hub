import { useState } from 'react'
import type { AccountInfo, HubState, IntegrationInfo } from '@shared/types'
import { timeAgo } from '../util'
import { AppIcon } from './AppIcon'
import { IntegrationCard } from './IntegrationCard'
import { DeleteButton, NameForm, NavRow, PageHead } from './Nav'
import { TodoList } from './TodoList'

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

      <div className="section-head spaced">
        <h2>Automation</h2>
      </div>
      <ul className="nav-list">
        <NavRow
          icon={<span className={`dot ${state.mailAgent.enabled ? 'ok' : ''}`} />}
          title="Email agent"
          meta={[
            state.mailAgent.enabled ? 'On' : 'Off',
            state.mailAgent.busy && 'working…',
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
              tick what each one is.
            </p>
          )}
        </div>
      ) : (
        <>
          <p className="muted small-print page-note">Tick what each integration is. It can be several at once.</p>
          <div className="cards">
            {integrations.map((integration) => (
              <IntegrationCard
                key={integration.id}
                integration={integration}
                state={state}
                mailAccess={state.mailAgent.destinations.find((d) => !d.local && d.id === integration.id)}
                onAddAccount={entity ? () => onAdd(integration) : undefined}
              />
            ))}
          </div>
        </>
      )}

      <CustomCategories state={state} />
    </>
  )
}

/** Own categories next to the built-in ones; shared by all entities. */
function CustomCategories({ state }: { state: HubState }) {
  const [mode, setMode] = useState<'view' | 'new' | string>('view')
  const custom = state.categories.filter((c) => !c.builtin)
  return (
    <details className="fold categories-fold" open={mode !== 'view' || undefined}>
      <summary>Custom categories</summary>
      <p className="muted small-print">
        Besides To-Do List, Project Management and Data Storage. Custom categories are shared by all entities.
      </p>
      <ul className="category-list">
        {custom.map((c) =>
          mode === c.id ? (
            <li key={c.id}>
              <NameForm
                initial={c.name}
                placeholder="Category name"
                submitLabel="Save"
                onSubmit={(name) => window.hub.renameCategory(c.id, name)}
                onCancel={() => setMode('view')}
              />
            </li>
          ) : (
            <li key={c.id} className="category-item">
              <span>{c.name}</span>
              <span className="spacer" />
              <button className="btn small ghost" onClick={() => setMode(c.id)}>Rename</button>
              <DeleteButton label="Delete" onDelete={() => window.hub.deleteCategory(c.id)} />
            </li>
          )
        )}
      </ul>
      {mode === 'new' ? (
        <NameForm
          placeholder="e.g. Calendar, CRM, Finance…"
          submitLabel="Create"
          onSubmit={(name) => window.hub.createCategory(name)}
          onCancel={() => setMode('view')}
        />
      ) : (
        <button className="btn small" onClick={() => setMode('new')}>New category</button>
      )}
    </details>
  )
}
