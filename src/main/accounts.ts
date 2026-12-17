import * as db from './db'
import { deleteSecret, getJsonSecret, setJsonSecret } from './keychain'
import { getProvider } from './oauth'
import type { OAuthTokens } from './oauth/types'
import { findService, listServices } from './services'
import { checkFolder, displayPath } from './services/folder'
import type { ApiClient, ServiceDefinition } from './services/types'
import { accountError, hubEvents, setAccountError } from './status'
import { SignInExpiredError } from './oauth/types'
import { FEATURED_SERVERS, displayName, publisherOf, registryServer, sourceLabel, toCatalogEntry } from './connectors/registry'
import { chooseSpec, setupForSpec, type ConnectorSpec } from './connectors/spec'
import * as upstream from './connectors/upstream'
import type { Access, AccountInfo, AccountSettings, AddTarget, ToolInfo, CatalogEntry, IntegrationInfo, Placement, SettingOption, SetupInfo } from '@shared/types'

/** A built-in service with hand-written tools, or an MCP server installed from the registry. */
export type Integration =
  | { kind: 'native'; id: string; name: string; publisher: string; source: string; service: ServiceDefinition }
  | { kind: 'connector'; id: string; name: string; publisher: string; source: string; spec: ConnectorSpec; catalogId: string }

/** Keychain contents for a native account. */
interface NativeCredentials {
  tokens?: OAuthTokens
  apiKey?: string
  /** Local folder accounts. */
  folder?: string
}

const credentialsKey = (accountId: string): string => `credentials:${accountId}`
const tokenCache = new Map<string, OAuthTokens>()
const refreshing = new Map<string, Promise<OAuthTokens>>()
let pendingAuthorization: AbortController | null = null

const nativeIntegration = (service: ServiceDefinition): Integration => ({
  kind: 'native',
  id: service.id,
  name: service.name,
  publisher: service.publisher,
  source: 'Built in',
  service
})

function connectorIntegration(row: db.ConnectorRow): Integration {
  return {
    kind: 'connector',
    id: row.id,
    name: row.name,
    publisher: row.publisher,
    source: row.source,
    spec: JSON.parse(row.spec) as ConnectorSpec,
    catalogId: row.catalogId
  }
}

export function listIntegrations(): Integration[] {
  return [...listServices().map(nativeIntegration), ...db.listConnectors().map(connectorIntegration)]
}

export function getIntegration(id: string): Integration | null {
  const service = findService(id)
  if (service) return nativeIntegration(service)
  const row = db.getConnector(id)
  return row ? connectorIntegration(row) : null
}

export function setupFor(integration: Integration): SetupInfo {
  if (integration.kind === 'connector') return setupForSpec(integration.spec)
  const { auth } = integration.service
  if (auth.type === 'oauth') return { auth: 'oauth', fields: [], provider: auth.provider }
  if (auth.type === 'folder') {
    return {
      auth: 'fields',
      fields: [{ key: 'folder', label: 'Folder or file', kind: 'folder', secret: false, required: true }],
      note: 'Claude can list, read, search and write files in this folder (or only this file), and nowhere else.'
    }
  }
  return {
    auth: 'fields',
    fields: [{ key: 'apiKey', label: auth.label, secret: true, required: true }],
    helpUrl: auth.helpUrl
  }
}

export function listAccountInfos(integrationId?: string): AccountInfo[] {
  return db.listAccounts(integrationId).map((a) => ({ ...a, error: accountError(a.id) }))
}

export function integrationInfo(integration: Integration): IntegrationInfo {
  const accounts = listAccountInfos(integration.id)
  const counts = accounts.map((a) => upstream.knownToolCount(a.id)).filter((c): c is number => c !== undefined)
  return {
    id: integration.id,
    name: integration.name,
    publisher: integration.publisher,
    source: integration.source,
    setup: setupFor(integration),
    canReconnect: integration.kind === 'connector' || integration.service.auth.type === 'oauth',
    toolCount: integration.kind === 'native' ? integration.service.tools.length : counts.length ? Math.max(...counts) : null,
    settings: integration.kind === 'native' ? (integration.service.settings ?? []).map((s) => s.def) : [],
    accounts
  }
}

// --- Catalog -----------------------------------------------------------------

const normalize = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '')

function nativeEntry(service: ServiceDefinition): CatalogEntry {
  return {
    id: `builtin:${service.id}`,
    name: service.name,
    publisher: service.publisher,
    description: service.description,
    official: true,
    source: 'Built in',
    setup: setupFor(nativeIntegration(service))
  }
}

/** Only apps built into the hub and official servers from the app makers themselves (e.g. Notion). */
export async function searchCatalog(query: string): Promise<CatalogEntry[]> {
  const local = [
    ...listServices().map(nativeEntry),
    ...(await Promise.all(FEATURED_SERVERS.map((s) => toCatalogEntry(s, '', true))))
  ]
  const q = normalize(query)
  if (!q) return local
  return local.filter((e) => normalize(`${e.name} ${e.publisher} ${e.description}`).includes(q))
}

// --- Accounts ------------------------------------------------------------------

function normalizeAlias(integrationId: string, alias: string, exceptId?: string): string {
  const clean = alias.trim()
  if (!clean) throw new Error('Account name cannot be empty.')
  if (clean.length > 40) throw new Error('Account name must be 40 characters or fewer.')
  if (db.aliasTaken(integrationId, clean, exceptId)) throw new Error(`An account named "${clean}" already exists.`)
  return clean
}

function uniqueConnectorId(name: string): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'app'
  let id = base
  for (let n = 2; getIntegration(id); n++) id = `${base}-${n}`
  return id
}

function requireAccount(accountId: string): { account: AccountInfo; integration: Integration } {
  const account = db.getAccount(accountId)
  const integration = account && getIntegration(account.integrationId)
  if (!account || !integration) throw new Error('Account not found.')
  return { account, integration }
}

export function upstreamAccount(account: AccountInfo, integration: Extract<Integration, { kind: 'connector' }>): upstream.UpstreamAccount {
  return {
    id: account.id,
    spec: integration.spec,
    loadCredentials: () =>
      getJsonSecret<upstream.ConnectorCredentials>(credentialsKey(account.id)) ?? { values: {}, oauth: {} },
    saveCredentials: (creds) => setJsonSecret(credentialsKey(account.id), creds)
  }
}

function beginAuthorization(): AbortController {
  pendingAuthorization?.abort()
  pendingAuthorization = new AbortController()
  return pendingAuthorization
}

function endAuthorization(controller: AbortController): void {
  if (pendingAuthorization === controller) pendingAuthorization = null
}

/** Runs the sign-in or key check for a native service and returns its credentials. */
async function authorizeNative(
  service: ServiceDefinition,
  values: Record<string, string>,
  signal: AbortSignal
): Promise<{ creds: NativeCredentials; identity: string }> {
  const { auth } = service
  if (auth.type === 'oauth') {
    const { tokens, email } = await getProvider(auth.provider).authorize(auth.scopes, signal)
    return { creds: { tokens }, identity: email }
  }
  if (auth.type === 'folder') {
    const folder = await checkFolder(values.folder ?? '', true)
    return { creds: { folder }, identity: displayPath(folder) }
  }
  const apiKey = values.apiKey?.trim() ?? ''
  const identity = await auth.identify(httpClient(async () => auth.headers(apiKey)))
  return { creds: { apiKey }, identity }
}

export async function addAccount(
  target: AddTarget,
  alias: string,
  values: Record<string, string>,
  placement?: Placement
): Promise<AccountInfo> {
  let integration: Integration | null = null
  let newConnector: Omit<db.ConnectorRow, 'createdAt'> | null = null

  if ('integrationId' in target) {
    integration = getIntegration(target.integrationId)
  } else if (target.catalogId.startsWith('builtin:')) {
    integration = getIntegration(target.catalogId.slice('builtin:'.length))
  } else {
    const existing = db.findConnectorByCatalogId(target.catalogId)
    if (existing) {
      integration = connectorIntegration(existing)
    } else {
      const server = registryServer(target.catalogId)
      const spec = server && chooseSpec(server).spec
      if (!server || !spec) throw new Error('This app cannot be connected.')
      newConnector = {
        id: uniqueConnectorId(displayName(server)),
        catalogId: target.catalogId,
        name: displayName(server),
        publisher: publisherOf(server.name),
        source: sourceLabel(spec),
        spec: JSON.stringify(spec)
      }
      integration = connectorIntegration({ ...newConnector, createdAt: Date.now() })
    }
  }
  if (!integration) throw new Error('Unknown integration.')

  // Accounts filed under an entity are named after it; a placeholder until then.
  if (placement) alias = `new-${Date.now()}`
  normalizeAlias(integration.id, alias)
  const missing = setupFor(integration).fields.filter((f) => f.required && !values[f.key]?.trim() && !f.defaultValue)
  if (missing.length) throw new Error(`Please fill in: ${missing.map((f) => f.label).join(', ')}.`)

  const controller = beginAuthorization()
  try {
    let creds: NativeCredentials | upstream.ConnectorCredentials
    let identity: string
    if (integration.kind === 'native') {
      ;({ creds, identity } = await authorizeNative(integration.service, values, controller.signal))
    } else {
      const connectorCreds: upstream.ConnectorCredentials = { values, oauth: {} }
      ;({ identity } = await upstream.authorize(integration.spec, connectorCreds, controller.signal))
      creds = connectorCreds
    }

    if (newConnector) db.insertConnector(newConnector)
    const account = db.insertAccount(integration.id, normalizeAlias(integration.id, alias), identity)
    if (placement) {
      db.placeAccount(account.id, placement.entityId, placement.categoryIds)
      db.nameAfterEntity(account.id)
      Object.assign(account, placement, { alias: db.getAccount(account.id)?.alias ?? account.alias })
    }
    setJsonSecret(credentialsKey(account.id), creds)
    if (integration.kind === 'connector') upstream.warmUp(upstreamAccount(account, integration))
    hubEvents.emit('changed')
    return account
  } finally {
    endAuthorization(controller)
  }
}

export function cancelAuthorization(): void {
  pendingAuthorization?.abort()
}

/** Signs in again (OAuth) or re-establishes the connection with the stored credentials. */
export async function reconnectAccount(accountId: string): Promise<void> {
  const { account, integration } = requireAccount(accountId)
  const controller = beginAuthorization()
  try {
    if (integration.kind === 'native') {
      const { creds, identity } = await authorizeNative(integration.service, {}, controller.signal)
      setJsonSecret(credentialsKey(accountId), creds)
      tokenCache.delete(accountId)
      db.updateAccountIdentity(accountId, identity)
    } else {
      const target = upstreamAccount(account, integration)
      const creds = target.loadCredentials()
      upstream.disconnect(accountId)
      await upstream.authorize(integration.spec, creds, controller.signal)
      target.saveCredentials(creds)
      upstream.warmUp(target)
    }
    setAccountError(accountId, undefined)
    hubEvents.emit('changed')
  } finally {
    endAuthorization(controller)
  }
}

export function renameAccount(accountId: string, alias: string): void {
  const { account } = requireAccount(accountId)
  db.renameAccount(accountId, normalizeAlias(account.integrationId, alias, accountId))
  hubEvents.emit('changed')
}

export function moveAccount(accountId: string, placement: Placement): void {
  const { account } = requireAccount(accountId)
  db.placeAccount(accountId, placement.entityId, placement.categoryIds)
  if (account.entityId !== placement.entityId) db.nameAfterEntity(accountId)
  hubEvents.emit('changed')
}

type SettingsChanges = Partial<Omit<AccountSettings, 'values'>> & { values?: Record<string, string> }

/** Saves notes, access for Claude and the email agent, and app-specific settings. A local folder setting also moves the account to that folder. */
export async function updateAccountSettings(accountId: string, changes: SettingsChanges): Promise<void> {
  const { account, integration } = requireAccount(accountId)
  const next: AccountSettings = { ...account.settings, values: { ...account.settings.values } }
  if (changes.notes !== undefined) next.notes = String(changes.notes).slice(0, 1000)
  for (const key of ['claudeAccess', 'agentAccess'] as const) {
    if (changes[key] === undefined) continue
    if (!db.isAccess(changes[key])) throw new Error('Access must be none, read, write or both.')
    next[key] = changes[key]
  }
  if (changes.disabledTools !== undefined) {
    const clean = (v: unknown): string[] => (Array.isArray(v) ? [...new Set(v.map(String))].slice(0, 500) : [])
    next.disabledTools = { claude: clean(changes.disabledTools.claude), agent: clean(changes.disabledTools.agent) }
  }
  const defs = integration.kind === 'native' ? (integration.service.settings ?? []).map((s) => s.def) : []
  for (const [key, raw] of Object.entries(changes.values ?? {})) {
    const value = String(raw ?? '')
    if (key.endsWith('Name') || key.endsWith('Kind')) {
      next.values[key] = value.slice(0, 200)
      continue
    }
    const def = defs.find((d) => d.key === key)
    if (!def) throw new Error(`Unknown setting "${key}".`)
    if (def.kind === 'local-path') {
      const folder = await checkFolder(value, def.accept !== 'folder')
      const creds = getJsonSecret<NativeCredentials>(credentialsKey(accountId)) ?? {}
      setJsonSecret(credentialsKey(accountId), { ...creds, folder })
      db.updateAccountIdentity(accountId, displayPath(folder))
      continue
    }
    if (value) next.values[key] = value
    else {
      delete next.values[key]
      delete next.values[`${key}Name`]
      delete next.values[`${key}Kind`]
    }
  }
  db.setAccountSettings(accountId, next)
  hubEvents.emit('changed')
}

export async function settingOptions(accountId: string, key: string, parentId?: string): Promise<SettingOption[]> {
  const { account, integration } = requireAccount(accountId)
  if (integration.kind !== 'native') throw new Error('This app has no settings to choose from.')
  const setting = integration.service.settings?.find((s) => s.def.key === key)
  if (!setting?.options) throw new Error(`Nothing to choose for "${key}".`)
  try {
    return await setting.options(apiClient(account, integration.service), parentId)
  } catch (error) {
    // Accounts connected before the hub asked for permission to see file names.
    if (/\b403\b|insufficient|scope/i.test((error as Error).message)) {
      throw new Error('Reconnect this account once so the hub may browse your Drive, or paste a link instead.')
    }
    throw error
  }
}

/** "https://docs.google.com/spreadsheets/d/ID/edit", ".../folders/ID" or a bare id → the id. */
const driveId = (linkOrId: string): string => {
  const text = linkOrId.trim()
  return text.match(/\/(?:d|folders)\/([\w-]{10,})/)?.[1] ?? text.match(/[?&]id=([\w-]{10,})/)?.[1] ?? text
}

export async function resolveSettingItem(accountId: string, key: string, linkOrId: string): Promise<SettingOption> {
  const { account, integration } = requireAccount(accountId)
  if (integration.kind !== 'native') throw new Error('This app has no settings to choose from.')
  const setting = integration.service.settings?.find((s) => s.def.key === key)
  if (!setting?.resolve) throw new Error('Paste is not supported here.')
  const id = driveId(linkOrId)
  if (!/^[\w-]{10,}$/.test(id)) throw new Error('Paste a Google Drive or Sheets link, or an id.')
  return setting.resolve(apiClient(account, integration.service), id)
}

/** What Claude is told about an account besides its name: limits and the user's notes. */
/** Who is asking the hub: Claude Code in the terminal (and other MCP clients) or the email agent. */
export type Caller = 'claude' | 'agent'

export const accessOf = (account: AccountInfo, caller: Caller): Access =>
  caller === 'agent' ? account.settings.agentAccess : account.settings.claudeAccess

/**
 * Whether the caller may use a tool on this account: read tools need read access, the others write
 * access, and the tool must not be switched off for this account.
 */
export function mayUse(account: AccountInfo, caller: Caller, tool: { readOnly: boolean; sensitive: boolean; name: string }): boolean {
  const access = accessOf(account, caller)
  const allowed = tool.sensitive ? access === 'admin' : access === 'admin' || access === 'both' || access === (tool.readOnly ? 'read' : 'write')
  return allowed && !account.settings.disabledTools[caller].includes(tool.name)
}

// Tools from MCP servers (e.g. Notion) that count as admin (sensitive). Their own "destructive" hint
// also marks ordinary edits, so the name decides.
const SENSITIVE_NAME = /delete|cancel|trash|purge|remove|share|permission|restore[-_]version/i

/** Whether a tool from an MCP server is admin (sensitive). */
export const connectorToolSensitive = (tool: { name: string; annotations?: { readOnlyHint?: boolean } }): boolean =>
  tool.annotations?.readOnlyHint !== true && SENSITIVE_NAME.test(tool.name)

const MAX_TOOL_NAME = 64

/** Prefixes upstream tool names with the app id unless they already start with it. */
export function hubToolName(integrationId: string, name: string): string {
  const prefix = integrationId.replace(/-/g, '_')
  const full = name.toLowerCase().replace(/-/g, '_').startsWith(prefix) ? name : `${prefix}_${name}`
  return full.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, MAX_TOOL_NAME)
}

/** Every tool the account's app offers, by hub tool name. Apps from the registry are started for this. */
export async function listAccountTools(accountId: string): Promise<Omit<ToolInfo, 'agentUse'>[]> {
  const { account, integration } = requireAccount(accountId)
  if (integration.kind === 'native') {
    return integration.service.tools.map((t) => ({ name: t.name, title: t.title, description: t.description, readOnly: t.readOnly, sensitive: t.sensitive === true }))
  }
  const tools = await upstream.toolsFor(upstreamAccount(account, integration), 20_000)
  if (!tools) throw new Error(`${integration.name} did not answer. Reconnect it or try again.`)
  return tools.map((t) => ({
    name: hubToolName(integration.id, t.name),
    title: t.title ?? t.annotations?.title ?? t.name,
    description: t.description ?? '',
    readOnly: t.annotations?.readOnlyHint === true,
    sensitive: connectorToolSensitive(t)
  }))
}

export const ACCESS_LABELS: Record<Access, string> = {
  none: 'no access',
  read: 'read only',
  write: 'write only (cannot read)',
  both: 'read and write',
  admin: 'read, write and admin (sensitive) tools'
}

/** What the account is used as, e.g. "To-Do List, Data Storage"; empty when nothing is ticked. */
export function usedAs(account: AccountInfo): string {
  return account.categoryIds.map((id) => db.categoryName(id)).filter(Boolean).join(', ')
}

/** The fixed categories with their meaning, for Claude's instructions. */
export const categoryGlossary = (): string => db.CATEGORIES.map((c) => `${c.name}: ${c.description}`).join('. ')

/** Notes about an account for Claude: its role, the caller's access when limited, its limits and the user's notes. */
export function accountNotes(account: AccountInfo, caller?: Caller): string[] {
  const integration = getIntegration(account.integrationId)
  const notes: string[] = []
  const role = usedAs(account)
  if (caller && role) notes.push(`used as ${role}`)
  if (caller && !['both', 'admin'].includes(accessOf(account, caller))) notes.push(ACCESS_LABELS[accessOf(account, caller)])
  if (integration?.kind === 'native') {
    for (const { def, note } of integration.service.settings ?? []) {
      const value = account.settings.values[def.key]
      if (note) {
        const text = note(account.settings.values)
        if (text) notes.push(text)
      } else if (value && def.kind !== 'local-path') {
        const kind = account.settings.values[`${def.key}Kind`]
        notes.push(`only ${kind === 'file' ? 'the file' : kind === 'folder' ? 'the folder' : def.label.toLowerCase()} "${account.settings.values[`${def.key}Name`] || value}" (id ${value})`)
      }
    }
  }
  if (account.settings.notes.trim()) notes.push(`notes: ${account.settings.notes.trim()}`)
  return notes
}

export async function removeAccount(accountId: string): Promise<void> {
  const { account, integration } = requireAccount(accountId)
  if (integration.kind === 'native' && integration.service.auth.type === 'oauth') {
    const tokens = getJsonSecret<NativeCredentials>(credentialsKey(accountId))?.tokens
    if (tokens) await getProvider(integration.service.auth.provider).revoke(tokens)
  }
  if (integration.kind === 'connector') {
    upstream.disconnect(accountId)
    upstream.forgetTools(accountId)
  }
  deleteSecret(credentialsKey(accountId))
  tokenCache.delete(accountId)
  db.deleteAccount(accountId)
  // Installed registry apps disappear with their last account.
  if (integration.kind === 'connector' && db.listAccounts(integration.id).length === 0) db.deleteConnector(integration.id)
  setAccountError(accountId, undefined)
  hubEvents.emit('changed')
}

/**
 * Renews every sign-in now and then. Sign-ins in use stay valid, and one that Google no longer
 * accepts shows up on the home screen right away instead of when Claude next needs it.
 */
export async function checkSignIns(): Promise<void> {
  for (const account of listAccountInfos()) {
    const integration = getIntegration(account.integrationId)
    if (integration?.kind !== 'native' || integration.service.auth.type !== 'oauth') continue
    await accessToken(account, integration.service, true).catch(() => undefined)
  }
  // Connectors use their sign-in now, so it is refreshed in time; ones that failed get another try.
  for (const integration of listIntegrations()) {
    if (integration.kind !== 'connector') continue
    for (const account of db.listAccounts(integration.id)) await upstream.keepAlive(upstreamAccount(account, integration))
  }
}

/** Opens connections to all connector apps in the background so tool lists are ready. */
export function warmUpConnectors(): void {
  for (const integration of listIntegrations()) {
    if (integration.kind !== 'connector') continue
    for (const account of db.listAccounts(integration.id)) upstream.warmUp(upstreamAccount(account, integration))
  }
}

// --- HTTP client for native services -----------------------------------------------

async function accessToken(account: AccountInfo, service: ServiceDefinition, forceRefresh: boolean): Promise<string> {
  let tokens = tokenCache.get(account.id) ?? getJsonSecret<NativeCredentials>(credentialsKey(account.id))?.tokens
  if (!tokens) throw new Error(`No credentials stored for "${account.alias}". Remove and reconnect the account.`)
  if (forceRefresh || tokens.expiresAt - Date.now() < 60_000) {
    // Share one refresh between concurrent tool calls.
    let pending = refreshing.get(account.id)
    if (!pending) {
      const provider = getProvider((service.auth as { provider: string }).provider)
      pending = provider
        .refresh(tokens)
        .then((fresh) => {
          setJsonSecret(credentialsKey(account.id), { tokens: fresh })
          setAccountError(account.id, undefined)
          return fresh
        })
        .catch((error: Error) => {
          // Only a sign-in Google itself rejects needs Reconnect; being offline does not.
          if (error instanceof SignInExpiredError) setAccountError(account.id, 'Sign-in expired. Click Reconnect.')
          throw error
        })
        .finally(() => refreshing.delete(account.id))
      refreshing.set(account.id, pending)
    }
    tokens = await pending
  }
  tokenCache.set(account.id, tokens)
  return tokens.accessToken
}

/** fetch wrapper that adds auth headers, retries once on 401/429 and turns API errors into messages. */
function httpClient(authHeaders: (forceRefresh: boolean) => Promise<Record<string, string>>): ApiClient {
  const request = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const send = async (force: boolean): Promise<Response> =>
      fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), ...(await authHeaders(force)) } })
    let res = await send(false)
    if (res.status === 401) res = await send(true)
    if (res.status === 429) {
      await new Promise((r) => setTimeout(r, 1100))
      res = await send(false)
    }
    if (!res.ok) {
      const body = await res.text()
      let message = body
      try {
        const parsed = JSON.parse(body) as { error?: { message?: string } | string; message?: string }
        message = (typeof parsed.error === 'object' ? parsed.error.message : parsed.error) ?? parsed.message ?? body
      } catch {
        // Not JSON.
      }
      throw new Error(`${res.status} ${res.statusText}: ${message.slice(0, 500)}`)
    }
    return res
  }
  return {
    json: async <T>(url: string, init?: RequestInit) => {
      const res = await request(url, init)
      const text = await res.text()
      return (text ? JSON.parse(text) : null) as T
    },
    text: async (url: string, init?: RequestInit) => (await request(url, init)).text()
  }
}

export function apiClient(account: AccountInfo, service: ServiceDefinition): ApiClient {
  return { ...baseClient(account, service), settings: account.settings.values }
}

function baseClient(account: AccountInfo, service: ServiceDefinition): ApiClient {
  const { auth } = service
  if (auth.type === 'oauth') {
    return httpClient(async (force) => ({ Authorization: `Bearer ${await accessToken(account, service, force)}` }))
  }
  if (auth.type === 'folder') {
    const fail = (): never => {
      throw new Error('Local folders have no web API.')
    }
    return {
      json: async () => fail(),
      text: async () => fail(),
      folder: () => {
        const folder = getJsonSecret<NativeCredentials>(credentialsKey(account.id))?.folder
        if (!folder) throw new Error(`No folder stored for "${account.alias}". Remove and add it again.`)
        return folder
      }
    }
  }
  return httpClient(async () => {
    const apiKey = getJsonSecret<NativeCredentials>(credentialsKey(account.id))?.apiKey
    if (!apiKey) throw new Error(`No API key stored for "${account.alias}". Remove and reconnect the account.`)
    return auth.headers(apiKey)
  })
}
