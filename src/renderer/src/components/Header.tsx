import type { ServerStatus } from '@shared/types'

export function Header({ server }: { server: ServerStatus }) {
  const address = server.url.replace(/^http:\/\//, '').replace(/\/mcp$/, '')
  return (
    <header className="header">
      <div>
        <h1>Personal MCP Hub</h1>
        <p className="muted">Your accounts, available to Claude Code.</p>
      </div>
      <div className={`status-pill ${server.running ? 'ok' : 'bad'}`} title={server.error ?? server.url}>
        <span className="dot" />
        {server.running ? `MCP server running · ${address}` : `MCP server stopped${server.error ? ` · ${server.error}` : ''}`}
      </div>
    </header>
  )
}
