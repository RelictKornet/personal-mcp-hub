import { useEffect, useState } from 'react'
import type { AccountInfo, SettingDef, SettingOption } from '@shared/types'
import { errorMessage } from '../util'

type Save = (changes: Parameters<typeof window.hub.updateAccountSettings>[1]) => Promise<void>

/** A list of choices loaded from the app, e.g. task lists or calendars. */
function ChoiceSetting({ account, def, save }: { account: AccountInfo; def: SettingDef; save: Save }) {
  const [options, setOptions] = useState<SettingOption[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const value = account.settings.values[def.key] ?? ''

  useEffect(() => {
    window.hub
      .settingOptions(account.id, def.key)
      .then(setOptions)
      .catch((e) => setError(errorMessage(e)))
  }, [account.id, def.key])

  return (
    <>
      <select
        value={value}
        disabled={!options}
        onChange={(e) => {
          const option = options?.find((o) => o.id === e.target.value)
          void save({ values: { [def.key]: e.target.value, [`${def.key}Name`]: option?.label ?? '' } })
        }}
      >
        <option value="">{def.emptyLabel}</option>
        {/* Keep the saved choice visible while the list loads or if it is gone. */}
        {value && !options?.some((o) => o.id === value) && (
          <option value={value}>{account.settings.values[`${def.key}Name`] || value}</option>
        )}
        {options?.map((o) => (
          <option key={o.id} value={o.id}>{o.label}</option>
        ))}
      </select>
      {!options && !error && <span className="muted small-print">Loading…</span>}
      {error && <span className="error">{error}</span>}
    </>
  )
}

/** Browse Google Drive and pick a folder or file (or paste a link); the account is then limited to it. */
function DriveItemSetting({ account, def, save }: { account: AccountInfo; def: SettingDef; save: Save }) {
  const [browsing, setBrowsing] = useState(false)
  const [path, setPath] = useState<SettingOption[]>([])
  const [items, setItems] = useState<SettingOption[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [link, setLink] = useState('')
  const [reconnecting, setReconnecting] = useState(false)
  const current = path[path.length - 1]
  const chosen = account.settings.values[def.key]
  const chosenKind = account.settings.values[`${def.key}Kind`]
  const acceptsFolders = def.accept !== 'file'
  const acceptsFiles = def.accept !== 'folder'

  useEffect(() => {
    if (!browsing) return
    setItems(null)
    setError(null)
    window.hub
      .settingOptions(account.id, def.key, current?.id)
      .then(setItems)
      .catch((e) => setError(errorMessage(e)))
  }, [browsing, account.id, def.key, current?.id, reconnecting])

  const choose = (item: SettingOption, trail: SettingOption[]) =>
    save({
      values: {
        [def.key]: item.id,
        [`${def.key}Name`]: [...trail.filter((p) => p.selectable !== false), item].map((p) => p.label).join(' / '),
        [`${def.key}Kind`]: item.kind ?? 'folder'
      }
    }).then(() => setBrowsing(false))

  const paste = async () => {
    setError(null)
    try {
      const item = await window.hub.resolveSettingItem(account.id, def.key, link)
      await save({ values: { [def.key]: item.id, [`${def.key}Name`]: item.label, [`${def.key}Kind`]: item.kind ?? 'file' } })
      setLink('')
      setBrowsing(false)
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  if (!browsing) {
    return (
      <>
        <span className={`setting-value ${chosen ? '' : 'muted'}`}>
          {chosen ? `${chosenKind === 'file' ? '📄' : '📁'} ${account.settings.values[`${def.key}Name`] || chosen}` : def.emptyLabel}
        </span>
        <button className="btn small" onClick={() => (setPath([]), setBrowsing(true))}>
          {chosen ? 'Change…' : 'Choose…'}
        </button>
        {chosen && (
          <button className="btn small ghost" onClick={() => void save({ values: { [def.key]: '' } })}>
            Remove limit
          </button>
        )}
      </>
    )
  }

  return (
    <div className="folder-browser">
      <div className="crumbs">
        <button className="crumb" onClick={() => setPath([])}>Drive</button>
        {path.map((p, i) => (
          <span key={p.id}>
            <span className="muted"> / </span>
            <button className="crumb" onClick={() => setPath(path.slice(0, i + 1))}>{p.label}</button>
          </span>
        ))}
      </div>
      <ul className="folder-list">
        {items === null && !error && <li className="muted">Loading…</li>}
        {items?.length === 0 && <li className="muted">Nothing here.</li>}
        {items?.map((item) =>
          item.kind === 'file' ? (
            <li key={item.id}>
              <button className="folder-item file" onClick={() => void choose(item, path)}>
                <span>📄 {item.label}</span>
                <span className="muted small-print">Choose</span>
              </button>
            </li>
          ) : (
            <li key={item.id}>
              <button className="folder-item" onClick={() => setPath([...path, item])}>
                <span>📁 {item.label}</span>
                <span className="nav-chevron">›</span>
              </button>
            </li>
          )
        )}
      </ul>
      {error && (
        <p className="error">
          {error}{' '}
          {/Reconnect/.test(error) && (
            <button
              className="btn small"
              disabled={reconnecting}
              onClick={async () => {
                setReconnecting(true)
                try {
                  await window.hub.reconnectAccount(account.id)
                } catch (e) {
                  setError(errorMessage(e))
                } finally {
                  setReconnecting(false)
                }
              }}
            >
              {reconnecting ? 'Reconnecting…' : 'Reconnect'}
            </button>
          )}
        </p>
      )}
      <div className="paste-row">
        <input value={link} placeholder="…or paste a Google Drive / Sheets link" onChange={(e) => setLink(e.target.value)} />
        <button className="btn small" disabled={!link.trim()} onClick={() => void paste()}>Use link</button>
      </div>
      <div className="browser-actions">
        <button className="btn small ghost" onClick={() => setBrowsing(false)}>Cancel</button>
        {acceptsFolders && (
          <button className="btn small primary" disabled={!current || current.selectable === false} onClick={() => void choose(current!, path.slice(0, -1))}>
            {current && current.selectable !== false ? `Use folder "${current.label}"` : acceptsFiles ? 'Choose a file or open a folder' : 'Open a folder first'}
          </button>
        )}
      </div>
    </div>
  )
}

/** A folder or file on this Mac; changing it moves the account there. */
function LocalPathSetting({ account, def, save }: { account: AccountInfo; def: SettingDef; save: Save }) {
  return (
    <>
      <span className="setting-value mono">{account.identity}</span>
      <button
        className="btn small"
        onClick={async () => {
          const path = await window.hub.chooseFolder(def.accept !== 'folder')
          if (path) await save({ values: { [def.key]: path } })
        }}
      >
        Change…
      </button>
    </>
  )
}

/** Basic settings every integration account has, plus the app's own. */
export function AccountSettingsPanel({ account, defs, onClose }: { account: AccountInfo; defs: SettingDef[]; onClose: () => void }) {
  const [notes, setNotes] = useState(account.settings.notes)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  useEffect(() => setNotes(account.settings.notes), [account.settings.notes])

  const save: Save = async (changes) => {
    setError(null)
    try {
      await window.hub.updateAccountSettings(account.id, changes)
      setSaved(true)
      setTimeout(() => setSaved(false), 1200)
    } catch (e) {
      setError(errorMessage(e))
      throw e
    }
  }
  const quiet = (p: Promise<void>) => void p.catch(() => undefined)

  return (
    <div className="account-settings full">
      {defs.map((def) => (
        <div key={def.key} className="setting">
          <div className="setting-head">
            <span className="setting-label">{def.label}</span>
            <span className="muted setting-help">{def.description}</span>
          </div>
          <div className="setting-control">
            {def.kind === 'choice' && <ChoiceSetting account={account} def={def} save={(c) => (quiet(save(c)), Promise.resolve())} />}
            {def.kind === 'drive-item' && <DriveItemSetting account={account} def={def} save={save} />}
            {def.kind === 'local-path' && <LocalPathSetting account={account} def={def} save={(c) => save(c).catch(() => undefined)} />}
          </div>
        </div>
      ))}

      <div className="setting">
        <div className="setting-head">
          <span className="setting-label">Read-only</span>
          <span className="muted setting-help">Claude can look things up but not create, change or delete anything here.</span>
        </div>
        <div className="setting-control">
          <label className="switch">
            <input type="checkbox" checked={account.settings.readOnly} onChange={(e) => quiet(save({ readOnly: e.target.checked }))} />
            <span>{account.settings.readOnly ? 'On' : 'Off'}</span>
          </label>
        </div>
      </div>

      <div className="setting">
        <div className="setting-head">
          <span className="setting-label">Notes for Claude</span>
          <span className="muted setting-help">Told to Claude with this account, e.g. what it is for or how to name things.</span>
        </div>
        <textarea
          rows={2}
          value={notes}
          maxLength={1000}
          placeholder="e.g. Only client projects. Name tasks “Client – Action”."
          onChange={(e) => setNotes(e.target.value)}
        />
      </div>

      {error && <p className="error">{error}</p>}
      <div className="settings-actions">
        {saved && <span className="muted">Saved</span>}
        <button className="btn small ghost" onClick={onClose}>Close</button>
        <button className="btn small primary" disabled={notes === account.settings.notes} onClick={() => quiet(save({ notes }))}>
          Save notes
        </button>
      </div>
    </div>
  )
}
