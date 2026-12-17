import { dirname } from 'node:path'
import { shell } from 'electron'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { ToolListChangedNotificationSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js'
import * as db from '../db'
import { findExecutable, loginShellPath } from '../executables'
import { hubEvents, setAccountError } from '../status'
import { HubOAuthProvider, waitForCallback, type StoredOAuth } from './oauth'
import { resolveArgs, resolveEnv, resolveHeaders, resolveUrl, type ConnectorSpec } from './spec'

/** Everything needed to reconnect a connector account, stored in the Keychain. */
export interface ConnectorCredentials {
  values: Record<string, string>
  oauth: StoredOAuth
}

interface Connection {
  client: Client
  tools: Tool[]
}

const REMOTE_TIMEOUT_MS = 30_000
// The first start of an npx/uvx package downloads it.
const PACKAGE_TIMEOUT_MS = 180_000

const connections = new Map<string, Promise<Connection>>()
const toolCounts = new Map<string, number>()

// The tool list of every connector account is kept from its last successful connection, so its tools
// stay listed for Claude even when the server is slow or briefly unreachable while Claude starts.
const cacheKey = (accountId: string): string => `connector_tools:${accountId}`

function cachedTools(accountId: string): Tool[] | null {
  try {
    const raw = db.getSetting(cacheKey(accountId))
    return raw ? (JSON.parse(raw) as Tool[]) : null
  } catch {
    return null
  }
}

function cacheTools(accountId: string, tools: Tool[]): void {
  if (tools.length > 0) db.setSetting(cacheKey(accountId), JSON.stringify(tools))
}

export function forgetTools(accountId: string): void {
  db.deleteSetting(cacheKey(accountId))
  toolCounts.delete(accountId)
}

/** Tool count from the last successful connection, for display. */
export function knownToolCount(accountId: string): number | undefined {
  return toolCounts.get(accountId) ?? cachedTools(accountId)?.length
}

/**
 * Token refreshes of remote servers, shared per refresh token. Parallel tool calls that all see an
 * expired access token would otherwise each spend the same refresh token; servers that rotate refresh
 * tokens reject the second one, which made the MCP SDK delete the fresh tokens and sign the account out.
 */
const refreshes = new Map<string, Promise<Response>>()

const sharedRefreshFetch: typeof fetch = (input, init) => {
  const body = init?.body
  const refreshToken = body instanceof URLSearchParams && body.get('grant_type') === 'refresh_token' ? body.get('refresh_token') : null
  if (!refreshToken) return fetch(input, init)
  let pending = refreshes.get(refreshToken)
  if (!pending) {
    pending = fetch(input, init)
    refreshes.set(refreshToken, pending)
    // Kept a while so a late duplicate gets the same answer instead of a rejected reuse.
    const forget = (): void => void setTimeout(() => refreshes.delete(refreshToken), 5 * 60_000)
    pending.then(forget, () => refreshes.delete(refreshToken))
  }
  return pending.then((response) => response.clone())
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(message)), ms)))
  ]).finally(() => clearTimeout(timer))
}

async function buildTransport(
  spec: ConnectorSpec,
  creds: ConnectorCredentials,
  authProvider: HubOAuthProvider | undefined,
  stderr: string[]
): Promise<Transport> {
  if (spec.type === 'remote') {
    const url = new URL(resolveUrl(spec, creds.values))
    const options = { authProvider, fetch: sharedRefreshFetch, requestInit: { headers: resolveHeaders(spec, creds.values) } }
    return spec.transport === 'sse' ? new SSEClientTransport(url, options) : new StreamableHTTPClientTransport(url, options)
  }

  const command = await findExecutable(spec.runtime)
  if (!command) throw new Error(`${spec.runtime} was not found. Install ${spec.runtime === 'npx' ? 'Node.js' : 'uv'} first.`)
  const pkg =
    spec.runtime === 'npx'
      ? `${spec.identifier}@${spec.version ?? 'latest'}`
      : spec.version
        ? `${spec.identifier}==${spec.version}`
        : spec.identifier
  const runtimeArgs = resolveArgs(spec.runtimeArgs, creds.values)
  const packageArgs = resolveArgs(spec.args, creds.values, spec.runtimeArgs.length)
  const transport = new StdioClientTransport({
    command,
    args: spec.runtime === 'npx' ? ['-y', ...runtimeArgs, pkg, ...packageArgs] : [...runtimeArgs, pkg, ...packageArgs],
    env: {
      ...getDefaultEnvironment(),
      PATH: `${dirname(command)}:${await loginShellPath()}`,
      ...resolveEnv(spec, creds.values)
    },
    stderr: 'pipe'
  })
  // Keep the tail of stderr for error messages (and so the pipe never fills up).
  transport.stderr?.on('data', (chunk: Buffer) => {
    stderr.push(chunk.toString())
    while (stderr.join('').length > 4000) stderr.shift()
  })
  return transport
}

async function listAllTools(client: Client): Promise<Tool[]> {
  const tools: Tool[] = []
  let cursor: string | undefined
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined)
    tools.push(...page.tools)
    cursor = page.nextCursor
  } while (cursor)
  return tools
}

interface OpenOptions {
  /** Allow opening the browser for sign-in. */
  interactive: boolean
  signal?: AbortSignal
  persist: () => void
  onClose?: () => void
}

async function open(spec: ConnectorSpec, creds: ConnectorCredentials, options: OpenOptions): Promise<Connection> {
  const stderr: string[] = []
  const provider = spec.type === 'remote' ? new HubOAuthProvider(creds.oauth, options.persist) : undefined
  const timeout = spec.type === 'remote' ? REMOTE_TIMEOUT_MS : PACKAGE_TIMEOUT_MS
  const newClient = (): Client => new Client({ name: 'personal-mcp-hub', version: '0.2.0' })

  const connect = async (client: Client): Promise<void> => {
    const transport = await buildTransport(spec, creds, provider, stderr)
    try {
      await withTimeout(client.connect(transport), timeout, 'The server did not respond in time.')
    } catch (error) {
      await transport.close().catch(() => undefined)
      throw error
    }
  }

  let client = newClient()
  try {
    await connect(client)
  } catch (error) {
    if (error instanceof UnauthorizedError && provider?.authorizationUrl && provider.lastState) {
      if (!options.interactive) throw new Error('Sign-in expired. Click Reconnect in Personal MCP Hub.')
      const callback = waitForCallback(provider.lastState, options.signal ?? new AbortController().signal)
      await shell.openExternal(provider.authorizationUrl.toString())
      const params = await callback
      if (params.get('error')) throw new Error(`Sign-in failed: ${params.get('error_description') ?? params.get('error')}`)
      const transport = (await buildTransport(spec, creds, provider, stderr)) as StreamableHTTPClientTransport | SSEClientTransport
      await transport.finishAuth(params.get('code') ?? '')
      client = newClient()
      await connect(client)
    } else {
      const detail = stderr.join('').trim().split('\n').slice(-3).join(' ')
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(detail ? `${message} (${detail.slice(0, 300)})` : message)
    }
  }

  const connection: Connection = { client, tools: await listAllTools(client) }
  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
    connection.tools = await listAllTools(client).catch(() => connection.tools)
  })
  client.onclose = options.onClose
  return connection
}

/**
 * Connects once interactively while an account is being added or reconnected,
 * filling `creds` with OAuth tokens. Returns a name for the account and its tool count.
 */
export async function authorize(
  spec: ConnectorSpec,
  creds: ConnectorCredentials,
  signal: AbortSignal
): Promise<{ identity: string; toolCount: number }> {
  const { client, tools } = await open(spec, creds, { interactive: true, signal, persist: () => undefined })
  await client.close()
  const identity =
    spec.type === 'remote' ? new URL(resolveUrl(spec, creds.values)).hostname : `${spec.identifier} (${spec.runtime})`
  return { identity, toolCount: tools.length }
}

/** Returns the live connection for an account, opening it on first use. */
function connection(accountId: string, spec: ConnectorSpec, creds: () => ConnectorCredentials, save: (c: ConnectorCredentials) => void): Promise<Connection> {
  let pending = connections.get(accountId)
  if (!pending) {
    const current = creds()
    pending = open(spec, current, {
      interactive: false,
      persist: () => save(current),
      onClose: () => {
        if (connections.get(accountId) === pending) connections.delete(accountId)
      }
    })
    connections.set(accountId, pending)
    pending.then(
      (c) => {
        toolCounts.set(accountId, c.tools.length)
        cacheTools(accountId, c.tools)
        setAccountError(accountId, undefined)
        hubEvents.emit('changed')
      },
      (error: Error) => {
        if (connections.get(accountId) === pending) connections.delete(accountId)
        setAccountError(accountId, error.message)
      }
    )
  }
  return pending
}

export interface UpstreamAccount {
  id: string
  spec: ConnectorSpec
  loadCredentials(): ConnectorCredentials
  saveCredentials(creds: ConnectorCredentials): void
}

const connect = (a: UpstreamAccount): Promise<Connection> => connection(a.id, a.spec, a.loadCredentials, a.saveCredentials)

/**
 * Tools of an account: live when it answers within `waitMs`, otherwise those of its last successful
 * connection (calls then wait for the connection). Null only if it never connected.
 */
export async function toolsFor(account: UpstreamAccount, waitMs: number): Promise<Tool[] | null> {
  const cached = cachedTools(account.id)
  try {
    // With a known list there is no need to keep Claude waiting long.
    return (await withTimeout(connect(account), cached ? Math.min(waitMs, 5_000) : waitMs, 'timeout')).tools
  } catch {
    return cached
  }
}

/** Errors that are about the connection, not the call; the call is tried once more on a new connection. */
const connectionProblem = (error: unknown): boolean =>
  /closed|ECONN|EPIPE|socket|network|fetch failed|terminated|timed? ?out|not connected|session|404|502|503|504/i.test(
    error instanceof Error ? error.message : String(error)
  )

export async function callTool(account: UpstreamAccount, name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  for (let attempt = 1; ; attempt++) {
    const { client } = await connect(account)
    try {
      return (await client.callTool({ name, arguments: args })) as CallToolResult
    } catch (error) {
      // Drop the connection so the next call starts fresh (e.g. after a crashed process or a restarted server).
      disconnect(account.id)
      if (attempt >= 2 || !connectionProblem(error)) throw error
    }
  }
}

/**
 * Talks to the server so its sign-in is used and refreshed even when Claude has not needed the app for
 * a while, and keeps the stored tool list current. A dropped connection is opened again.
 */
export async function keepAlive(account: UpstreamAccount): Promise<void> {
  try {
    const c = await connect(account)
    c.tools = await withTimeout(listAllTools(c.client), REMOTE_TIMEOUT_MS, 'The server did not respond in time.')
    toolCounts.set(account.id, c.tools.length)
    cacheTools(account.id, c.tools)
  } catch {
    disconnect(account.id)
    warmUp(account)
  }
}

export function warmUp(account: UpstreamAccount): void {
  void connect(account).catch(() => undefined)
}

export function disconnect(accountId: string): void {
  const pending = connections.get(accountId)
  connections.delete(accountId)
  void pending?.then((c) => c.client.close()).catch(() => undefined)
}

export function disconnectAll(): void {
  for (const id of [...connections.keys()]) disconnect(id)
}
