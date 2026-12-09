import { useState } from 'react'
import type { HubState } from '@shared/types'
import { errorMessage } from '../util'

interface Todo {
  key: string
  title: string
  detail?: string
  action: string
  run: () => void | Promise<void>
}

/** What needs the user before Claude can use everything; hidden when nothing does. */
export function TodoList({
  state,
  onCreateEntity,
  onAddIntegration,
  onOpenClaude
}: {
  state: HubState
  onCreateEntity: () => void
  onAddIntegration: (entityId: string) => void
  onOpenClaude: () => void
}) {
  const [busy, setBusy] = useState<string | null>(null)
  const [failed, setFailed] = useState<Record<string, string>>({})

  const todos: Todo[] = []
  for (const integration of state.integrations) {
    for (const account of integration.accounts) {
      if (!account.error) continue
      todos.push({
        key: `reconnect:${account.id}`,
        title: `${integration.name} · ${account.alias}`,
        detail: `${account.identity} · ${account.error}`,
        action: 'Reconnect',
        run: () => window.hub.reconnectAccount(account.id)
      })
    }
  }
  if (state.entities.length === 0) {
    todos.push({
      key: 'entity',
      title: 'Create your first entity',
      detail: 'One for each company, project or part of your life.',
      action: 'New entity',
      run: onCreateEntity
    })
  }
  for (const entity of state.entities) {
    if (state.integrations.some((i) => i.accounts.some((a) => a.entityId === entity.id))) continue
    todos.push({
      key: `add:${entity.id}`,
      title: `${entity.name} has no integrations yet`,
      detail: 'Connect its calendar, to-do list, Drive, Notion or a folder.',
      action: 'Add integration',
      run: () => onAddIntegration(entity.id)
    })
  }
  if (!state.claude.registered || state.claude.registrationOutdated) {
    todos.push({
      key: 'claude',
      title: 'Connect Claude Code',
      detail: 'So Claude can use your integrations.',
      action: 'Set up',
      run: onOpenClaude
    })
  }
  if (todos.length === 0) return null

  const act = async (todo: Todo) => {
    setBusy(todo.key)
    setFailed(({ [todo.key]: _, ...rest }) => rest)
    try {
      await todo.run()
    } catch (e) {
      setFailed((f) => ({ ...f, [todo.key]: errorMessage(e) }))
    } finally {
      setBusy(null)
    }
  }

  return (
    <section className="todo">
      <h2>To do</h2>
      <ul>
        {todos.map((todo) => (
          <li key={todo.key}>
            <span className="todo-dot" />
            <div className="todo-text">
              <span className="todo-title">{todo.title}</span>
              {(failed[todo.key] || todo.detail) && (
                <span className={failed[todo.key] ? 'error small-print' : 'muted small-print'}>{failed[todo.key] ?? todo.detail}</span>
              )}
            </div>
            <button className="btn small primary" disabled={busy !== null} onClick={() => void act(todo)}>
              {busy === todo.key ? 'Working…' : todo.action}
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
