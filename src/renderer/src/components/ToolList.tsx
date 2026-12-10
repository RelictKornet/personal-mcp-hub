import { useEffect, useState } from 'react'
import type { Access, AccountInfo, ToolInfo } from '@shared/types'
import { errorMessage } from '../util'

type Who = 'claude' | 'agent'

const allows = (access: Access, readOnly: boolean): boolean => access === 'both' || access === (readOnly ? 'read' : 'write')

/**
 * Every tool of the account's app, each switched on or off for Claude and for the email agent.
 * A switch counts only when the account's access allows the tool at all; otherwise it is greyed out.
 */
export function ToolList({ account, save }: { account: AccountInfo; save: (changes: { disabledTools: AccountInfo['settings']['disabledTools'] }) => Promise<void> }) {
  const [tools, setTools] = useState<ToolInfo[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const { disabledTools, claudeAccess, agentAccess } = account.settings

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

  const access: Record<Who, Access> = { claude: claudeAccess, agent: agentAccess }
  const who: Record<Who, string> = { claude: 'Claude', agent: 'the email agent' }

  const cell = (tool: ToolInfo, w: Who) => {
    if (w === 'agent' && tool.agentUse === 'never') {
      return <span className="muted tool-na" title="The email agent never gets this tool">—</span>
    }
    const allowed = allows(access[w], tool.readOnly)
    const on = !disabledTools[w].includes(tool.name)
    const title = !allowed
      ? `Blocked: access for ${who[w]} is "${access[w]}" on this account`
      : w === 'agent' && tool.agentUse === 'chat'
        ? 'Only in the chat about a processed email, where you are there to steer'
        : `${on ? 'On' : 'Off'} for ${who[w]}`
    return (
      <label className={`tool-switch ${allowed ? '' : 'blocked'}`} title={title}>
        <input type="checkbox" checked={allowed && on} disabled={!allowed || busy} onChange={(e) => void set(w, [tool.name], e.target.checked)} />
        {w === 'agent' && tool.agentUse === 'chat' && <span className="muted tool-note">chat</span>}
      </label>
    )
  }

  return (
    <div className="setting tools-setting">
      <div className="setting-head">
        <span className="setting-label">Tools</span>
        <span className="muted setting-help">
          Switch single tools on or off for this account. Greyed out: the access above does not allow it. “chat”: the email agent
          gets it only when you chat with it about an email.
        </span>
      </div>
      {error && <p className="error">{error}</p>}
      {!tools && !error && <p className="muted small-print">Loading tools…</p>}
      {tools && (
        <table className="tool-table">
          <thead>
            <tr>
              <th>Tool</th>
              {(['claude', 'agent'] as Who[]).map((w) => {
                const names = tools.filter((t) => (w === 'claude' || t.agentUse !== 'never') && allows(access[w], t.readOnly)).map((t) => t.name)
                const allOn = names.every((n) => !disabledTools[w].includes(n))
                return (
                  <th key={w} className="tool-col">
                    {w === 'claude' ? 'Claude' : 'Email agent'}
                    {names.length > 0 && (
                      <button className="link-button" disabled={busy} onClick={() => void set(w, names, !allOn)}>
                        {allOn ? 'none' : 'all'}
                      </button>
                    )}
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {tools.map((tool) => (
              <tr key={tool.name}>
                <td>
                  <div className="tool-name">
                    <span>{tool.title}</span>
                    <span className={`tag ${tool.readOnly ? '' : 'tag-write'}`}>{tool.readOnly ? 'Read' : 'Write'}</span>
                  </div>
                  <div className="muted tool-id">{tool.name}</div>
                  {tool.description && <div className="muted tool-desc" title={tool.description}>{tool.description}</div>}
                </td>
                <td className="tool-col">{cell(tool, 'claude')}</td>
                <td className="tool-col">{cell(tool, 'agent')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}
