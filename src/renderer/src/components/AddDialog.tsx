import { useEffect, useRef, useState } from 'react'
import type { AddTarget, CatalogEntry, HubState, IntegrationInfo, Placement, SetupInfo } from '@shared/types'
import { errorMessage } from '../util'
import { AppIcon } from './AppIcon'
import { CategoryChecks } from './CategoryChecks'

interface Props {
  state: HubState
  /** Set when adding another account to an existing integration. */
  integration: IntegrationInfo | null
  /** Entity and category the new account is filed under. */
  placement: Placement
  onClose: () => void
}

/** What the setup step needs, whether it came from the catalog or an existing integration. */
interface Selection {
  target: AddTarget
  name: string
  publisher: string
  official: boolean
  source: string
  setup: SetupInfo
}


function CredentialsForm({ provider }: { provider: HubState['providers'][number] }) {
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const [error, setError] = useState<string | null>(null)

  return (
    <form
      className="stack"
      onSubmit={async (e) => {
        e.preventDefault()
        try {
          await window.hub.setProviderCredentials(provider.id, clientId, clientSecret)
        } catch (err) {
          setError(errorMessage(err))
        }
      }}
    >
      <p className="muted">
        Connecting {provider.name} needs your own OAuth client, created once. In{' '}
        <a href="#" onClick={(e) => (e.preventDefault(), void window.hub.openExternal(provider.setupUrl))}>
          Google Cloud Console
        </a>{' '}
        enable the APIs you want (Google Calendar API, Google Tasks API, Google Sheets API, Google Drive API), then create an OAuth client of type <b>Desktop app</b>. It is stored in your
        Keychain.
      </p>
      <label>
        Client ID
        <input autoFocus value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="…apps.googleusercontent.com" />
      </label>
      <label>
        Client secret
        <input type="password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} />
      </label>
      {error && <p className="error">{error}</p>}
      <div className="dialog-actions">
        <button className="btn primary" disabled={!clientId || !clientSecret}>Save</button>
      </div>
    </form>
  )
}

function CatalogRow({ entry, onSelect }: { entry: CatalogEntry; onSelect: () => void }) {
  return (
    <li>
      <button className="catalog-option" disabled={!!entry.unsupportedReason} onClick={onSelect}>
        <AppIcon name={entry.name} size={32} />
        <span className="catalog-text">
          <span className="catalog-name">
            <b>{entry.name}</b>
            {entry.official && <span className="badge">Official</span>}
          </span>
          <span className="muted catalog-meta">
            {entry.source} · {entry.publisher}
            {entry.unsupportedReason && ` · ${entry.unsupportedReason}`}
          </span>
          <span className="muted catalog-desc">{entry.description}</span>
        </span>
      </button>
    </li>
  )
}

function SearchStep({ onSelect }: { onSelect: (entry: CatalogEntry) => void }) {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<CatalogEntry[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const latest = useRef(0)

  useEffect(() => {
    const request = ++latest.current
    setLoading(true)
    const timer = setTimeout(
      () => {
        window.hub
          .searchCatalog(query)
          .then((entries) => request === latest.current && (setResults(entries), setError(null)))
          .catch((e) => request === latest.current && setError(errorMessage(e)))
          .finally(() => request === latest.current && setLoading(false))
      },
      query ? 300 : 0
    )
    return () => clearTimeout(timer)
  }, [query])

  return (
    <div className="stack">
      <div className="search">
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden>
          <path d="m20 20-4.2-4.2M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14Z" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
        <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search apps…" />
        {loading && <span className="spinner small" />}
      </div>
      <p className="list-label">{query.trim() ? 'Matching apps' : 'Available apps'}</p>
      {error && <p className="error">{error}</p>}
      {results && results.length === 0 && !loading && <p className="muted empty-results">No app found for "{query}".</p>}
      <ul className="catalog-list">
        {results?.map((entry) => <CatalogRow key={entry.id} entry={entry} onSelect={() => onSelect(entry)} />)}
      </ul>
    </div>
  )
}

export function AddDialog({ state, integration, placement, onClose }: Props) {
  const [selection, setSelection] = useState<Selection | null>(
    integration && {
      target: { integrationId: integration.id },
      name: integration.name,
      publisher: integration.publisher,
      official: true,
      source: integration.source,
      setup: integration.setup
    }
  )
  const [values, setValues] = useState<Record<string, string>>({})
  const [categoryIds, setCategoryIds] = useState(placement.categoryIds)
  const [waiting, setWaiting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const provider = selection?.setup.provider ? state.providers.find((p) => p.id === selection.setup.provider) : undefined

  const close = () => {
    if (waiting) void window.hub.cancelAuthorization()
    onClose()
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const select = (entry: CatalogEntry) => {
    setSelection({ target: { catalogId: entry.id }, ...entry })
    setValues(Object.fromEntries(entry.setup.fields.map((f) => [f.key, f.defaultValue ?? ''])))
    setError(null)
  }

  const pickFolder = async (key: string) => {
    const folder = await window.hub.chooseFolder(true)
    if (!folder) return
    setValues((v) => ({ ...v, [key]: folder }))
  }

  const connect = async () => {
    if (!selection) return
    setWaiting(true)
    setError(null)
    try {
      await window.hub.addAccount(selection.target, '', values, { ...placement, categoryIds })
      onClose()
    } catch (e) {
      setError(errorMessage(e))
      setWaiting(false)
    }
  }

  const setup = selection?.setup
  const waitingText =
    setup?.auth === 'oauth'
      ? 'Finish signing in in your browser…'
      : selection?.source === 'npm' || selection?.source === 'PyPI'
        ? `Starting ${selection.name}… The first start can take a minute.`
        : 'Connecting…'

  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="dialog" role="dialog" aria-modal>
        <div className="dialog-head">
          <div>
            <h2>{selection ? `Connect ${selection.name}` : 'Add integration'}</h2>
            <p className="muted dialog-sub">
              For {state.entities.find((e) => e.id === placement.entityId)?.name}
            </p>
          </div>
          <button className="btn small ghost" onClick={close} aria-label="Close">✕</button>
        </div>

        {!selection && <SearchStep onSelect={select} />}

        {selection && setup && provider && !provider.configured && <CredentialsForm provider={provider} />}

        {selection && setup && (!provider || provider.configured) && !waiting && (
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault()
              void connect()
            }}
          >
            {!selection.official && (
              <p className="notice">
                Third-party server published by <b>{selection.publisher}</b>. It can see everything Claude accesses
                through it.
              </p>
            )}
            {setup.fields.map((field) =>
              field.kind === 'folder' ? (
                <div key={field.key} className="field">
                  <span className="field-label">{field.label}</span>
                  <div className="folder-pick">
                    <input
                      readOnly
                      value={values[field.key] ?? ''}
                      placeholder="No folder or file chosen"
                      onClick={() => void pickFolder(field.key)}
                    />
                    <button type="button" className="btn small" onClick={() => void pickFolder(field.key)}>Choose…</button>
                  </div>
                </div>
              ) : (
              <label key={field.key}>
                <span>
                  {field.label}
                  {!field.required && <span className="muted"> (optional)</span>}
                </span>
                <input
                  type={field.secret ? 'password' : 'text'}
                  value={values[field.key] ?? ''}
                  placeholder={field.defaultValue}
                  onChange={(e) => setValues({ ...values, [field.key]: e.target.value })}
                />
                {field.description && <span className="muted field-help">{field.description}</span>}
              </label>
              )
            )}
            <div className="field">
              <span className="field-label">What is it?</span>
              <CategoryChecks categories={state.categories} value={categoryIds} onChange={setCategoryIds} />
            </div>
            <p className="muted">
              {setup.auth === 'oauth' && setup.provider && ' Your browser opens to sign in.'}
              {setup.note && ` ${setup.note}`}
              {setup.helpUrl && (
                <>
                  {' '}
                  <a href="#" onClick={(e) => (e.preventDefault(), void window.hub.openExternal(setup.helpUrl!))}>
                    Where do I find this?
                  </a>
                </>
              )}
            </p>
            {error && <p className="error">{error}</p>}
            <div className="dialog-actions">
              {!integration && (
                <button type="button" className="btn ghost" onClick={() => setSelection(null)}>Back</button>
              )}
              <button
                className="btn primary"
                disabled={setup.fields.some((f) => f.required && f.kind === 'folder' && !values[f.key])}
              >
                {setup.auth === 'oauth' && provider ? `Continue with ${provider.name}` : 'Connect'}
              </button>
            </div>
          </form>
        )}

        {waiting && (
          <div className="waiting">
            <span className="spinner" />
            <p>{waitingText}</p>
            <button className="btn ghost" onClick={close}>Cancel</button>
          </div>
        )}
      </div>
    </div>
  )
}
