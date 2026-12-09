import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { accountNotes, apiClient, listAccountInfos, listIntegrations, upstreamAccount, type Integration } from '../accounts'
import { handleOAuthCallback } from '../connectors/oauth'
import * as upstream from '../connectors/upstream'
import * as db from '../db'
import * as mailFiles from '../mail/files'
import { unsubscribe } from '../mail/unsubscribe'
import { escapeHtml, resultPage } from '../oauth/loopback'
import type { AccountInfo } from '@shared/types'

const MAX_BODY_BYTES = 4 * 1024 * 1024
// How long a tools/list request waits for a registry app that is still starting.
const UPSTREAM_LIST_WAIT_MS = 8_000
const MAX_TOOL_NAME = 64

const INSTRUCTIONS = `Personal MCP Hub exposes the user's connected apps and accounts through one server.
Every tool takes an optional "account" argument (named "hub_account" where the tool already has an "account" field):
an account name such as "Personal" or "Business", or the account's email. It can be omitted when only one account
is connected for that app. Call list_accounts to see what is connected.`

/** Emits `request` with `{ clientName?: string }` for every authenticated MCP request. */
export const mcpEvents = new EventEmitter()

interface HubTool {
  tool: Tool
  call(args: Record<string, unknown>): Promise<CallToolResult>
}

const describeAccounts = (accounts: AccountInfo[]): string =>
  accounts
    .map((a) => {
      const notes = accountNotes(a)
      return `"${a.alias}" (${a.identity}${notes.length ? `; ${notes.join('; ')}` : ''})`
    })
    .join(', ')

/** Read-only accounts refuse tools that change something. */
function checkWrite(account: AccountInfo, readOnly: boolean, appName: string): void {
  if (!readOnly && account.settings.readOnly) {
    throw new Error(`The ${appName} account "${account.alias}" is read-only. The user can change that in Personal MCP Hub.`)
  }
}

function resolveAccount(accounts: AccountInfo[], requested: unknown, appName: string): AccountInfo {
  if (requested === undefined || requested === '') {
    if (accounts.length === 1) return accounts[0]
    throw new Error(`Several ${appName} accounts are connected. Pass the account: one of ${describeAccounts(accounts)}.`)
  }
  const needle = String(requested).trim().toLowerCase()
  const match =
    accounts.find((a) => a.alias.toLowerCase() === needle) ??
    accounts.find((a) => a.identity.toLowerCase() === needle) ??
    accounts.find((a) => a.id === requested)
  if (!match) throw new Error(`No ${appName} account "${requested}". Connected: ${describeAccounts(accounts)}.`)
  return match
}

const textResult = (value: unknown): CallToolResult => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
})

const errorResult = (error: unknown): CallToolResult => ({
  ...textResult(error instanceof Error ? error.message : String(error)),
  isError: true
})

function accountProperty(accounts: AccountInfo[]): object {
  return {
    type: 'string',
    description:
      accounts.length === 1
        ? `Optional. Only "${accounts[0].alias}" is connected.`
        : `Account name or email: ${accounts.map((a) => `"${a.alias}"`).join(', ')}.`
  }
}

/** Prefixes upstream tool names with the app id unless they already start with it. */
function hubToolName(integrationId: string, name: string): string {
  const prefix = integrationId.replace(/-/g, '_')
  const full = name.toLowerCase().replace(/-/g, '_').startsWith(prefix) ? name : `${prefix}_${name}`
  return full.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, MAX_TOOL_NAME)
}

function nativeTools(integration: Extract<Integration, { kind: 'native' }>, accounts: AccountInfo[]): HubTool[] {
  const { service } = integration
  return service.tools.map((tool) => {
    const schema = z.object(tool.input)
    const jsonSchema = z.toJSONSchema(schema, { io: 'input' }) as Tool['inputSchema'] & { $schema?: string }
    delete jsonSchema.$schema
    jsonSchema.properties = { account: accountProperty(accounts), ...jsonSchema.properties }
    return {
      tool: {
        name: tool.name,
        title: `${service.name}: ${tool.title}`,
        description: `${tool.description}\n\nConnected ${service.name} accounts: ${describeAccounts(accounts)}.`,
        inputSchema: jsonSchema,
        annotations: { readOnlyHint: tool.readOnly, openWorldHint: true }
      },
      async call({ account: requested, ...args }) {
        const account = resolveAccount(accounts, requested, service.name)
        checkWrite(account, tool.readOnly, service.name)
        const parsed = schema.safeParse(args)
        if (!parsed.success) throw new Error(`Invalid arguments: ${z.prettifyError(parsed.error)}`)
        return textResult(await tool.run(parsed.data as never, apiClient(account, service)))
      }
    }
  })
}

async function connectorTools(integration: Extract<Integration, { kind: 'connector' }>, accounts: AccountInfo[]): Promise<HubTool[]> {
  const targets = accounts.map((account) => ({ account, upstream: upstreamAccount(account, integration) }))
  const lists = await Promise.all(targets.map((t) => upstream.toolsFor(t.upstream, UPSTREAM_LIST_WAIT_MS)))

  // Accounts usually expose the same tools; merge them and remember which accounts have each one.
  const merged = new Map<string, { tool: Tool; targets: typeof targets }>()
  lists.forEach((tools, i) => {
    for (const tool of tools ?? []) {
      const entry = merged.get(tool.name) ?? { tool, targets: [] }
      entry.targets.push(targets[i])
      merged.set(tool.name, entry)
    }
  })

  return [...merged.values()].map(({ tool, targets: available }) => {
    const available_accounts = available.map((t) => t.account)
    const properties = tool.inputSchema.properties ?? {}
    const accountKey = 'account' in properties ? 'hub_account' : 'account'
    return {
      tool: {
        ...tool,
        name: hubToolName(integration.id, tool.name),
        title: `${integration.name}: ${tool.title ?? tool.annotations?.title ?? tool.name}`,
        description: `${tool.description ?? ''}\n\nConnected ${integration.name} accounts: ${describeAccounts(available_accounts)}.`.trim(),
        inputSchema: { ...tool.inputSchema, properties: { [accountKey]: accountProperty(available_accounts), ...properties } }
      },
      async call(args) {
        const { [accountKey]: requested, ...rest } = args
        const account = resolveAccount(available_accounts, requested, integration.name)
        checkWrite(account, tool.annotations?.readOnlyHint === true, integration.name)
        const target = available.find((t) => t.account.id === account.id)!
        return upstream.callTool(target.upstream, tool.name, rest)
      }
    }
  })
}

const MAIL_ID = {
  type: 'integer',
  description: 'The Mail-ID of the email (from the email header the agent was given). Omit to use the email selected in Apple Mail.'
}
const FOLDER = {
  type: 'string',
  description: 'Optional subfolder inside the files folder, e.g. "Rechnungen/2026". Created if missing.'
}

const optionalInt = (v: unknown): number | undefined => (v === undefined || v === null || v === '' ? undefined : Number(v))
const optionalString = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined)

/** Tools that save Apple Mail attachments, or a whole email as a PDF, into the hub's files folder. */
function mailFileTools(): HubTool[] {
  const where = `Files are saved inside ${mailFiles.filesFolder()} and never overwrite existing files.`
  return [
    {
      tool: {
        name: 'mail_list_attachments',
        title: 'Mail: list attachments',
        description: 'List the attachments of an Apple Mail email with their index, file name, type and size. Inline images of the email body are marked inline.',
        inputSchema: { type: 'object', properties: { mail_id: MAIL_ID } },
        annotations: { readOnlyHint: true }
      },
      call: async (args) => textResult(await mailFiles.listAttachments(optionalInt(args.mail_id)))
    },
    {
      tool: {
        name: 'mail_save_attachments',
        title: 'Mail: save attachments',
        description: `Save attachments of an Apple Mail email as files. Without "attachments" every real attachment is saved under its own name. The original file extension is always kept. ${where}`,
        inputSchema: {
          type: 'object',
          properties: {
            mail_id: MAIL_ID,
            folder: FOLDER,
            attachments: {
              type: 'array',
              description: 'Optional. Which attachments to save (index from mail_list_attachments, starting at 1) and an optional new file name each.',
              items: {
                type: 'object',
                properties: {
                  index: { type: 'integer', minimum: 1 },
                  filename: { type: 'string', description: 'New file name without folder, e.g. "2026-11-27 Telekom Rechnung".' }
                },
                required: ['index']
              }
            }
          }
        },
        annotations: { readOnlyHint: false, destructiveHint: false }
      },
      async call(args) {
        const picks = Array.isArray(args.attachments)
          ? (args.attachments as { index?: unknown; filename?: unknown }[]).map((p) => ({
              index: Number(p.index),
              filename: optionalString(p.filename)
            }))
          : undefined
        if (picks?.some((p) => !Number.isInteger(p.index) || p.index < 1)) throw new Error('Each attachment needs an index of 1 or more.')
        return textResult(await mailFiles.saveAttachments(optionalInt(args.mail_id), optionalString(args.folder), picks))
      }
    },
    {
      tool: {
        name: 'mail_save_as_pdf',
        title: 'Mail: save email as PDF',
        description: `Save an Apple Mail email itself as a PDF (sender, recipients, date and subject on top, then the body with its images). Use this for invoices and receipts that are the email text rather than an attachment. ${where}`,
        inputSchema: {
          type: 'object',
          properties: {
            mail_id: MAIL_ID,
            folder: FOLDER,
            filename: { type: 'string', description: 'File name without folder; ".pdf" is added. Defaults to the subject.' }
          }
        },
        annotations: { readOnlyHint: false, destructiveHint: false }
      },
      call: async (args) =>
        textResult(await mailFiles.saveAsPdf(optionalInt(args.mail_id), optionalString(args.folder), optionalString(args.filename) ?? ''))
    },
    {
      tool: {
        name: 'mail_unsubscribe',
        title: 'Mail: unsubscribe from a newsletter',
        description:
          'Unsubscribe from the mailing list an Apple Mail email came from, using only its List-Unsubscribe header: a one-click request (RFC 8058) or an unsubscribe email sent through Mail. Links in the email body are never opened. Returns unsubscribed: false with a reason when the sender offers no safe automatic way.',
        inputSchema: { type: 'object', properties: { mail_id: MAIL_ID } },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
      },
      call: async (args) => textResult(await unsubscribe(optionalInt(args.mail_id)))
    }
  ]
}

/** Every tool the hub currently exposes, reflecting the accounts connected right now. */
async function collectTools(): Promise<HubTool[]> {
  const integrations = listIntegrations()
  const listAccounts: HubTool = {
    tool: {
      name: 'list_accounts',
      title: 'List connected accounts',
      description: 'List every connected account with its app, account name, identity (email, company or server), and the entity (company, project or part of life) and categories (what it is used as, e.g. To-Do List) it belongs to.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true }
    },
    async call() {
      const names = new Map(integrations.map((i) => [i.id, i.name]))
      const entities = new Map(db.listEntities().map((e) => [e.id, e.name]))
      const categories = new Map(db.listCategories().map((c) => [c.id, c.name]))
      return textResult(
        listAccountInfos().map((a) => ({
          app: names.get(a.integrationId) ?? a.integrationId,
          account: a.alias,
          identity: a.identity,
          ...(a.entityId && entities.has(a.entityId) ? { entity: entities.get(a.entityId) } : {}),
          ...(accountNotes(a).length ? { settings: accountNotes(a) } : {}),
          ...(a.categoryIds.length ? { categories: a.categoryIds.map((id) => categories.get(id)).filter(Boolean) } : {}),
          ...(a.error ? { error: a.error } : {})
        }))
      )
    }
  }

  const groups = await Promise.all(
    integrations.map(async (integration) => {
      const accounts = listAccountInfos(integration.id)
      if (accounts.length === 0) return []
      return integration.kind === 'native' ? nativeTools(integration, accounts) : connectorTools(integration, accounts)
    })
  )

  // First tool wins if two apps produce the same name.
  const tools = new Map<string, HubTool>([['list_accounts', listAccounts], ...mailFileTools().map((t) => [t.tool.name, t] as [string, HubTool])])
  for (const tool of groups.flat()) if (!tools.has(tool.tool.name)) tools.set(tool.tool.name, tool)
  return [...tools.values()]
}

/** `only`: tool names the client asked to be limited to (X-Hub-Tools header), all tools otherwise. */
function buildMcpServer(only?: Set<string>): Server {
  const server = new Server(
    { name: 'personal-mcp-hub', version: '0.2.0' },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS }
  )
  let tools: Promise<HubTool[]> | null = null
  const getTools = (): Promise<HubTool[]> =>
    (tools ??= collectTools().then((all) => (only ? all.filter((t) => only.has(t.tool.name)) : all)))

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: (await getTools()).map((t) => t.tool) }))
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = (await getTools()).find((t) => t.tool.name === request.params.name)
    if (!tool) return errorResult(`Unknown tool: ${request.params.name}. The account may have been removed.`)
    try {
      return await tool.call(request.params.arguments ?? {})
    } catch (error) {
      return errorResult(error)
    }
  })
  return server
}

function tokenMatches(header: string | undefined, token: string): boolean {
  const expected = Buffer.from(`Bearer ${token}`)
  const actual = Buffer.from(header ?? '')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY_BYTES) throw new Error('Request body too large')
    chunks.push(chunk as Buffer)
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined
}

function sendError(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }))
}

function clientNameOf(body: unknown): string | undefined {
  const messages = Array.isArray(body) ? body : [body]
  for (const m of messages) {
    const msg = m as { method?: string; params?: { clientInfo?: { name?: string } } }
    if (msg?.method === 'initialize') return msg.params?.clientInfo?.name
  }
  return undefined
}

export function startMcpServer(port: number, token: string): Promise<HttpServer> {
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`])

  const http = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (!allowedHosts.has(req.headers.host ?? '')) return sendError(res, 403, 'Forbidden')

    // OAuth redirects from remote MCP servers land here (opened in the user's browser).
    if (url.pathname === '/oauth/callback' && req.method === 'GET') {
      const known = handleOAuthCallback(url.searchParams)
      const error = url.searchParams.get('error')
      res.writeHead(known ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(
        !known
          ? resultPage('Sign-in link expired', 'Start again from Personal MCP Hub.')
          : error
            ? resultPage('Sign-in failed', `${escapeHtml(error)}. You can close this tab.`)
            : resultPage('Account connected', 'You can close this tab and return to Personal MCP Hub.')
      )
      return
    }

    if (url.pathname !== '/mcp') return sendError(res, 404, 'Not found')
    // Reject browsers (cross-site requests) and unauthenticated callers.
    if (req.headers.origin) return sendError(res, 403, 'Forbidden')
    if (!tokenMatches(req.headers.authorization, token)) return sendError(res, 401, 'Unauthorized')
    // Stateless server: no SSE stream or sessions to resume or end.
    if (req.method !== 'POST') return sendError(res, 405, 'Method not allowed')

    try {
      const body = await readJson(req)
      mcpEvents.emit('request', { clientName: clientNameOf(body) })
      // The email agent sends the tools it may use, so it never sees the others.
      const header = req.headers['x-hub-tools']
      const only = typeof header === 'string' ? new Set(header.split(',').map((t) => t.trim())) : undefined
      const server = buildMcpServer(only)
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
      res.on('close', () => {
        void transport.close()
        void server.close()
      })
      await server.connect(transport)
      await transport.handleRequest(req, res, body)
    } catch (error) {
      if (!res.headersSent) sendError(res, 400, error instanceof Error ? error.message : 'Bad request')
    }
  })

  return new Promise((resolve, reject) => {
    http.once('error', reject)
    http.listen(port, '127.0.0.1', () => {
      http.off('error', reject)
      resolve(http)
    })
  })
}
