import { useCallback, useEffect, useRef, useState } from 'react'
import type { HubState, IntegrationInfo, Placement } from '@shared/types'
import { AddDialog } from './components/AddDialog'
import { ClaudeSection } from './components/ClaudeSection'
import { Header } from './components/Header'
import { MailAgentSection } from './components/MailAgentSection'
import { PageHead } from './components/Nav'
import { EntityPage, HomePage } from './components/Pages'
import { RunDetail } from './components/RunDetail'

/** Where the user is; the app opens one level at a time. */
type Route =
  | { page: 'home' }
  | { page: 'entity'; entityId: string }
  | { page: 'mail' }
  | { page: 'run'; runId: number }
  | { page: 'claude' }

export function App() {
  const [state, setState] = useState<HubState | null>(null)
  const [stack, setStack] = useState<Route[]>([{ page: 'home' }])
  const scrolls = useRef<number[]>([])
  // null: closed; otherwise where the new account goes and, optionally, for which app.
  const [adding, setAdding] = useState<{ placement: Placement; integration: IntegrationInfo | null } | null>(null)

  useEffect(() => {
    const refresh = () => void window.hub.getState().then(setState)
    refresh()
    const unsubscribe = window.hub.onStateChanged(setState)
    // Registration can change outside the app (e.g. `claude mcp remove`), so re-check now and then.
    window.addEventListener('focus', refresh)
    const timer = setInterval(refresh, 15_000)
    return () => {
      unsubscribe()
      window.removeEventListener('focus', refresh)
      clearInterval(timer)
    }
  }, [])

  const open = useCallback((route: Route) => {
    scrolls.current.push(window.scrollY)
    setStack((s) => [...s, route])
    window.scrollTo(0, 0)
  }, [])
  const back = useCallback(() => {
    setStack((s) => (s.length > 1 ? s.slice(0, -1) : s))
    const y = scrolls.current.pop() ?? 0
    requestAnimationFrame(() => window.scrollTo(0, y))
  }, [])

  // A task's link to its email was opened: show that email, with the email page under it for Back.
  useEffect(
    () =>
      window.hub.onOpenRun((runId) => {
        scrolls.current = [0, 0]
        setAdding(null)
        setStack([{ page: 'home' }, { page: 'mail' }, { page: 'run', runId }])
        window.scrollTo(0, 0)
      }),
    []
  )

  // Escape goes up one level, unless a dialog or a text field has it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement
      if (e.key !== 'Escape' || adding || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return
      back()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [adding, back])

  if (!state) return null
  const route = stack[stack.length - 1]
  // The email page stays mounted under an opened email, so its search and page are kept.
  const mailMounted = stack.some((r) => r.page === 'mail')

  return (
    <>
      {route.page === 'home' && (
        <main className="app">
          <Header server={state.server} />
          <HomePage
            state={state}
            onOpenEntity={(entityId) => open({ page: 'entity', entityId })}
            onOpenMail={() => open({ page: 'mail' })}
            onOpenClaude={() => open({ page: 'claude' })}
            onAddIntegration={(entityId) => setAdding({ placement: { entityId, categoryIds: [] }, integration: null })}
          />
        </main>
      )}

      {route.page === 'entity' && (
        <main className="app page">
          <EntityPage
            state={state}
            entityId={route.entityId}
            onBack={back}
            onAdd={(integration) => setAdding({ placement: { entityId: route.entityId, categoryIds: [] }, integration })}
          />
        </main>
      )}

      {mailMounted && (
        <main className="app page" hidden={route.page !== 'mail'}>
          <PageHead back="Home" onBack={back} title="Email agent" />
          <MailAgentSection agent={state.mailAgent} onOpenRun={(runId) => open({ page: 'run', runId })} />
        </main>
      )}

      {route.page === 'run' && <RunDetail id={route.runId} state={state} onBack={back} />}

      {route.page === 'claude' && (
        <main className="app page">
          <PageHead back="Home" onBack={back} title="Claude Code" />
          <ClaudeSection claude={state.claude} server={state.server} />
        </main>
      )}

      {adding && (
        <AddDialog state={state} integration={adding.integration} placement={adding.placement} onClose={() => setAdding(null)} />
      )}
    </>
  )
}
