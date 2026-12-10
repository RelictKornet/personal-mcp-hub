import { useEffect, useState } from 'react'
import type { Access, AccountInfo, ToolInfo } from '@shared/types'
import { errorMessage } from '../util'

type Who = 'claude' | 'agent'
type Group = 'read' | 'write' | 'admin'

const GROUPS: { id: Group; label: string; help: string }[] = [
  { id: 'read', label: 'Read', help: 'Look things up; change nothing.' },
  { id: 'write', label: 'Write', help: 'Create and change things.' },
  { id: 'admin', label: 'Admin (sensitive)', help: 'Delete, share or overwrite. Only with access “Admin (sensitive)”.' }
]

const groupOf = (tool: ToolInfo): Group => (tool.sensitive ? 'admin' : tool.readOnly ? 'read' : 'write')

/** Whether the account's access lets a tool through at all (before its own switch). */
const allows = (access: Access, tool: ToolInfo): boolean =>
  tool.sensitive ? access === 'admin' : access === 'admin' || access === 'both' || access === (tool.readOnly ? 'read' : 'write')

/**
 * Every tool of the account's app, grouped into Read, Write and Admin (sensitive), each switched on
 * or off for Claude and for the email agent. A switch counts only when the account's access allows
 * the tool at all; otherwise it is greyed out.
 */
export function ToolList({ account, save }: { account: AccountInfo; save: (changes: { disabledTools: AccountInfo['settings']['disabledTools'] }) => Promise<void> }) {
  const [tools, setTools] = useState<ToolInfo[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const { disabledTools, claudeAccess, agentAccess } = account.settings
  const access: Record<Who, Access> = { claude: claudeAccess, agent: agentAccess }
  const whoName: Record<Who, string> = { claude: 'Claude', agent: 'the email agent' }

  useEffect(() => {
    setTools(null)
    setError(null)
    window.hub
      .listAccountTools(account.id)
      .then(setTools)
      .catch((e) => setError(errorMessage(e)))
  }, [account.id])

  const set = async (who: Who, names: string[], on: boolean) => {
    const current = new Set(disabledTools[who])
    for (const name of names) on ? current.delete(name) : current.add(name)
    setBusy(true)
    try {
      await save({ disabledTools: { ...disabledTools, [who]: [...current] } })
    } catch {
      // The panel shows the error.
    } finally {
      setBusy(false)
    }
  }

  const usable = (tool: ToolInfo, who: Who) => (who === 'claude' || tool.agentUse !== 'never') && allows(access[who], tool)

  const cell = (tool: ToolInfo, who: Who) => {
    const label = who === 'claude' ? 'Claude' : 'Email agent'
    if (who === 'agent' && tool.agentUse === 'never') {
      return (
        <span className="tool-switch na" title="The email agent never gets this tool">
          <span className="tool-who">{label}</span>—
        </span>
      )
    }
    const allowed = allows(access[who], tool)
    const on = !disabledTools[who].includes(tool.name)
    const title = !allowed
      ? tool.sensitive
        ? `Admin (sensitive): needs access “Admin (sensitive)” for ${whoName[who]}`
        : `Blocked: access for ${whoName[who]} is “${access[who]}” on this account`
      : who === 'agent' && tool.agentUse === 'chat'
        ? 'Only in the chat about a processed email, where you are there to steer'
        : `${on ? 'On' : 'Off'} for ${whoName[who]}`
    return (
      <label className={`tool-switch ${allowed ? '' : 'blocked'}`} title={title}>
        <input type="checkbox" checked={allowed && on} disabled={!allowed || busy} onChange={(e) => void set(who, [tool.name], e.target.checked)} />
        <span className="tool-who">{label}</span>
        {who === 'agent' && tool.agentUse === 'chat' && <span className="muted tool-note">(chat)</span>}
      </label>
    )
  }

  /** "all" / "none" for one group and one column. */
  const bulk = (group: ToolInfo[], who: Who) => {
    const names = group.filter((t) => usable(t, who)).map((t) => t.name)
    if (names.length === 0) return null
    const allOn = names.every((n) => !disabledTools[who].includes(n))
    return (
      <button className="link-button" disabled={busy} onClick={() => void set(who, names, !allOn)}>
        {who === 'claude' ? 'Claude' : 'Email agent'}: {allOn ? 'none' : 'all'}
      </button>
    )
  }

  return (
    <div className="setting tools-setting">
      <div className="setting-head">
        <span className="setting-label">Tools</span>
        <span className="muted setting-help">
          Every tool of this app, switched on or off for this account. Greyed out: the access above does not allow it. “(chat)”:
          the email agent gets it only when you chat with it about an email. “—”: the email agent never gets it.
        </span>
      </div>
      {error && <p className="error">{error}</p>}
      {!tools && !error && <p className="muted small-print">Loading tools…</p>}
      {tools &&
        GROUPS.map((g) => {
          const group = tools.filter((t) => groupOf(t) === g.id)
          if (group.length === 0) return null
          return (
            <section key={g.id} className={`tool-group ${g.id}`}>
              <div className="tool-group-head">
                <span className="tool-group-title">
                  {g.label} <span className="muted">· {group.length}</span>
                </span>
                <span className="muted tool-group-help">{g.help}</span>
                <span className="tool-bulk">
                  {bulk(group, 'claude')}
                  {bulk(group, 'agent')}
                </span>
              </div>
              <ul className="tool-rows">
                {group.map((tool) => (
                  <li key={tool.name} className="tool-row">
                    <div className="tool-info">
                      <span className="tool-title">{tool.title}</span>
                      <span className="muted tool-id">{tool.name}</span>
                      {tool.description && <span className="muted tool-desc" title={tool.description}>{tool.description}</span>}
                    </div>
                    <div className="tool-switches">
                      {cell(tool, 'claude')}
                      {cell(tool, 'agent')}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )
        })}
    </div>
  )
}
