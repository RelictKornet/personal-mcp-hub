import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

export const resultPage = (title: string, body: string): string => `<!doctype html>
<html><head><meta charset="utf-8"><title>${title}</title>
<style>body{font:15px -apple-system,system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0;background:#f6f6f4;color:#1d1d1f}
div{text-align:center}h1{font-size:20px;font-weight:600;margin:0 0 8px}p{margin:0;color:#6e6e73}</style></head>
<body><div><h1>${title}</h1><p>${body}</p></div></body></html>`

export const escapeHtml = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

export interface LoopbackRedirect {
  redirectUri: string
  /** Resolves with the callback's query parameters once the browser returns. */
  waitForCallback(): Promise<URLSearchParams>
  close(): void
}

/**
 * Starts a one-shot HTTP listener on 127.0.0.1 for the OAuth redirect
 * (RFC 8252 loopback flow for native apps).
 */
export async function startLoopback(signal: AbortSignal, timeoutMs = 5 * 60_000): Promise<LoopbackRedirect> {
  let resolveCallback!: (params: URLSearchParams) => void
  let rejectCallback!: (error: Error) => void
  const callback = new Promise<URLSearchParams>((resolve, reject) => {
    resolveCallback = resolve
    rejectCallback = reject
  })

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== '/callback') {
      res.writeHead(404).end()
      return
    }
    const error = url.searchParams.get('error')
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(
      error
        ? resultPage('Sign-in failed', `${escapeHtml(error)}. You can close this tab.`)
        : resultPage('Account connected', 'You can close this tab and return to Personal MCP Hub.')
    )
    resolveCallback(url.searchParams)
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  const close = (): void => {
    clearTimeout(timer)
    server.close()
    server.closeAllConnections()
  }
  const timer = setTimeout(() => rejectCallback(new Error('Sign-in timed out.')), timeoutMs)
  signal.addEventListener('abort', () => rejectCallback(new Error('Sign-in cancelled.')), { once: true })
  callback.then(close, close)

  return {
    redirectUri: `http://127.0.0.1:${port}/callback`,
    waitForCallback: () => callback,
    close
  }
}
