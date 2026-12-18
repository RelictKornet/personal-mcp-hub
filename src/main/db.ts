import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Access, AccountInfo, AccountSettings, AgentStep, CategoryInfo, EntityInfo, MailChatMessage, MailRun } from '@shared/types'

// Non-secret metadata only. Credentials are stored in the Keychain, keyed by account id.
let db: DatabaseSync

export function openDatabase(dir: string): void {
  db = new DatabaseSync(join(dir, 'hub.db'))
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id             TEXT PRIMARY KEY,
      integration_id TEXT NOT NULL,
      alias          TEXT NOT NULL,
      identity       TEXT NOT NULL,
      created_at     INTEGER NOT NULL,
      UNIQUE (integration_id, alias COLLATE NOCASE)
    );
    CREATE TABLE IF NOT EXISTS connectors (
      id          TEXT PRIMARY KEY,
      catalog_id  TEXT NOT NULL,
      name        TEXT NOT NULL,
      publisher   TEXT NOT NULL,
      source      TEXT NOT NULL,
      spec        TEXT NOT NULL,
      created_at  INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mail_runs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      sender      TEXT NOT NULL,
      subject     TEXT NOT NULL,
      status      TEXT NOT NULL,
      summary     TEXT NOT NULL DEFAULT '',
      cost_usd    REAL,
      started_at  INTEGER NOT NULL,
      finished_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS mail_seen (
      message_id TEXT PRIMARY KEY,
      seen_at    INTEGER NOT NULL
    );
  `)
  // Databases from version 0.1 used service_id/email.
  const columns = (db.prepare('PRAGMA table_info(accounts)').all() as { name: string }[]).map((c) => c.name)
  if (columns.includes('email')) {
    db.exec('ALTER TABLE accounts RENAME COLUMN service_id TO integration_id')
    db.exec('ALTER TABLE accounts RENAME COLUMN email TO identity')
  }
  // Since 0.3 the email agent keeps each email, what it did and its Claude session, for the detail page and chat.
  const runColumns = (db.prepare('PRAGMA table_info(mail_runs)').all() as { name: string }[]).map((c) => c.name)
  for (const [name, type] of [['email', "TEXT NOT NULL DEFAULT ''"], ['steps', "TEXT NOT NULL DEFAULT '[]'"], ['result', "TEXT NOT NULL DEFAULT ''"], ['session_id', 'TEXT'], ['attempts', 'INTEGER NOT NULL DEFAULT 1']]) {
    if (!runColumns.includes(name)) db.exec(`ALTER TABLE mail_runs ADD COLUMN ${name} ${type}`)
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS mail_chat (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id      INTEGER NOT NULL,
      role        TEXT NOT NULL,
      text        TEXT NOT NULL DEFAULT '',
      steps       TEXT NOT NULL DEFAULT '[]',
      status      TEXT NOT NULL,
      cost_usd    REAL,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS mail_chat_run ON mail_chat (run_id, id);
  `)
  migrateEntities()
  // Since 0.7 accounts are named after their entity.
  if (!db.prepare("SELECT value FROM settings WHERE key = 'entity_names'").get()) {
    const ids = db.prepare('SELECT id FROM accounts WHERE entity_id IS NOT NULL ORDER BY created_at').all() as { id: string }[]
    // Free all names first, so renaming one account cannot collide with an old name of another.
    for (const { id } of ids) db.prepare('UPDATE accounts SET alias = ? WHERE id = ?').run(`tmp-${id}`, id)
    for (const { id } of ids) nameAfterEntity(id)
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('entity_names', '1')").run()
  }
  // Since 0.6 every account has settings (notes for Claude, read-only, app-specific values).
  const accountColumns = (db.prepare('PRAGMA table_info(accounts)').all() as { name: string }[]).map((c) => c.name)
  if (!accountColumns.includes('settings')) db.exec("ALTER TABLE accounts ADD COLUMN settings TEXT NOT NULL DEFAULT '{}'")
  migrateFixedCategories()
  migrateAccess()
}

// --- Entities and categories ---------------------------------------------------

/** The only categories there are. Each is explained to Claude, so it knows what every integration is for. */
export const CATEGORIES: CategoryInfo[] = [
  { id: 'todo', name: 'To-Do List', description: "where the user's tasks and to-dos live: look here for open tasks and add new ones here" },
  { id: 'project-management', name: 'Project Management', description: 'projects, plans, notes and documentation: look things up and record project work here' },
  { id: 'data-storage', name: 'Data Storage', description: "where the user's files and documents are kept: search and read them here, and save new files here" },
  { id: 'calendar', name: 'Calendar', description: 'appointments, meetings and deadlines: check availability and add events here' },
  { id: 'ai-tool', name: 'AI Tool', description: 'a tool for your own work: use it freely to compute, draft or keep working data while doing a task' }
]
const BUILTIN_CATEGORIES = CATEGORIES.slice(0, 3)

/** Where existing accounts of an app are filed when entities are introduced. */
const DEFAULT_CATEGORY: Record<string, string> = {
  'google-tasks': 'todo',
  notion: 'project-management',
  'google-sheets': 'data-storage',
  'google-calendar': 'calendar'
}

/**
 * Since 0.4 accounts belong to an entity and a category. Existing accounts are filed under an
 * entity named like the account ("Work and Private" → Work), and a category that fits the app.
 */
function migrateEntities(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS entities (
      id         TEXT PRIMARY KEY,
      name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS categories (
      id         TEXT PRIMARY KEY,
      name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
      builtin    INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
  `)
  const insertCategory = db.prepare('INSERT OR IGNORE INTO categories (id, name, builtin, created_at) VALUES (?, ?, ?, ?)')
  BUILTIN_CATEGORIES.forEach((c, i) => insertCategory.run(c.id, c.name, 1, i))

  const columns = (db.prepare('PRAGMA table_info(accounts)').all() as { name: string }[]).map((c) => c.name)
  if (columns.includes('entity_id')) return migrateMultiCategories()
  db.exec('ALTER TABLE accounts ADD COLUMN entity_id TEXT')
  db.exec('ALTER TABLE accounts ADD COLUMN category_id TEXT')

  const accounts = db.prepare('SELECT id, integration_id, alias FROM accounts ORDER BY created_at').all() as {
    id: string
    integration_id: string
    alias: string
  }[]
  const entityIds = new Map<string, string>()
  for (const account of accounts) {
    const name = account.alias.split(/\s+(?:and|&|\+|und)\s+|\s*[,/]\s*/i)[0].trim() || account.alias
    let entityId = entityIds.get(name.toLowerCase())
    if (!entityId) {
      entityId = randomUUID()
      entityIds.set(name.toLowerCase(), entityId)
      db.prepare('INSERT INTO entities (id, name, created_at) VALUES (?, ?, ?)').run(entityId, name, Date.now())
    }
    const categoryId = DEFAULT_CATEGORY[account.integration_id] ?? null
    if (categoryId === 'calendar') insertCategory.run('calendar', 'Calendar', 0, Date.now())
    db.prepare('UPDATE accounts SET entity_id = ?, category_id = ? WHERE id = ?').run(entityId, categoryId, account.id)
  }
  migrateMultiCategories()
}

/** Since 0.5 an account can have several categories; the single one of 0.4 becomes the first. */
function migrateMultiCategories(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS account_categories (
      account_id  TEXT NOT NULL,
      category_id TEXT NOT NULL,
      PRIMARY KEY (account_id, category_id)
    );
  `)
  if (db.prepare("SELECT value FROM settings WHERE key = 'multi_categories'").get()) return
  db.exec(`INSERT OR IGNORE INTO account_categories (account_id, category_id)
           SELECT id, category_id FROM accounts WHERE category_id IS NOT NULL`)
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('multi_categories', '1')").run()
}

export function listEntities(): EntityInfo[] {
  return db.prepare('SELECT id, name FROM entities ORDER BY name COLLATE NOCASE').all() as unknown as EntityInfo[]
}

/**
 * Since 0.8 the categories are fixed. Custom ones named like a fixed one ("Calendar", "Tool") become
 * that one; other custom categories are removed from their accounts.
 */
function migrateFixedCategories(): void {
  if (db.prepare("SELECT value FROM settings WHERE key = 'fixed_categories'").get()) return
  const fixed = new Set(CATEGORIES.map((c) => c.id))
  const custom = (db.prepare('SELECT id, name FROM categories').all() as { id: string; name: string }[]).filter((c) => !fixed.has(c.id))
  db.exec('BEGIN')
  try {
    for (const c of custom) {
      const target = /calendar|kalender/i.test(c.name) ? 'calendar' : /tool|\bai\b|\bki\b/i.test(c.name) ? 'ai-tool' : null
      if (target) db.prepare('INSERT OR IGNORE INTO account_categories (account_id, category_id) SELECT account_id, ? FROM account_categories WHERE category_id = ?').run(target, c.id)
      db.prepare('DELETE FROM account_categories WHERE category_id = ?').run(c.id)
      db.prepare('DELETE FROM categories WHERE id = ?').run(c.id)
    }
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('fixed_categories', '1')").run()
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/**
 * Since 0.8 each account says what Claude and the email agent may do with it. Read-only accounts
 * stay read-only for Claude; the email agent keeps the apps it was allowed to use.
 */
function migrateAccess(): void {
  if (db.prepare("SELECT value FROM settings WHERE key = 'access_modes'").get()) return
  let agentApps: string[] = ['google-tasks']
  try {
    agentApps = JSON.parse(getSetting('mail_destinations') ?? '["google-tasks"]') as string[]
  } catch {
    // Unreadable: keep the default.
  }
  const rows = db.prepare('SELECT id, integration_id, settings FROM accounts').all() as { id: string; integration_id: string; settings: string }[]
  for (const row of rows) {
    let raw: Record<string, unknown> = {}
    try {
      raw = JSON.parse(row.settings || '{}') as Record<string, unknown>
    } catch {
      // Unreadable settings count as none.
    }
    const claudeAccess: Access = raw.readOnly === true ? 'read' : 'both'
    const next = { ...raw, claudeAccess, agentAccess: agentApps.includes(row.integration_id) ? claudeAccess : 'none' }
    delete (next as { readOnly?: unknown }).readOnly
    db.prepare('UPDATE accounts SET settings = ? WHERE id = ?').run(JSON.stringify(next), row.id)
  }
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('access_modes', '1')").run()
}

export function listCategories(): CategoryInfo[] {
  return CATEGORIES
}

export const categoryName = (id: string): string | undefined => CATEGORIES.find((c) => c.id === id)?.name

const cleanName = (name: string, what: string): string => {
  const clean = name.trim().replace(/\s+/g, ' ')
  if (!clean) throw new Error(`The ${what} needs a name.`)
  if (clean.length > 40) throw new Error(`Keep the ${what} name under 40 characters.`)
  return clean
}

const nameTaken = (table: 'entities', name: string, exceptId = ''): boolean =>
  db.prepare(`SELECT id FROM ${table} WHERE name = ? COLLATE NOCASE AND id != ?`).get(name, exceptId) !== undefined

export function createEntity(name: string): EntityInfo {
  const clean = cleanName(name, 'entity')
  if (nameTaken('entities', clean)) throw new Error(`There is already an entity called "${clean}".`)
  const entity = { id: randomUUID(), name: clean }
  db.prepare('INSERT INTO entities (id, name, created_at) VALUES (?, ?, ?)').run(entity.id, entity.name, Date.now())
  return entity
}

export function renameEntity(id: string, name: string): void {
  const clean = cleanName(name, 'entity')
  if (nameTaken('entities', clean, id)) throw new Error(`There is already an entity called "${clean}".`)
  db.prepare('UPDATE entities SET name = ? WHERE id = ?').run(clean, id)
  for (const row of db.prepare('SELECT id FROM accounts WHERE entity_id = ?').all(id) as { id: string }[]) nameAfterEntity(row.id)
}

/**
 * Accounts have no names of their own: Claude refers to them by their entity ("Work"), and a
 * second account of the same app in that entity becomes "Work 2".
 */
export function nameAfterEntity(accountId: string): void {
  const row = db
    .prepare('SELECT a.integration_id, e.name FROM accounts a JOIN entities e ON e.id = a.entity_id WHERE a.id = ?')
    .get(accountId) as { integration_id: string; name: string } | undefined
  if (!row) return
  for (let n = 1; ; n++) {
    const alias = n === 1 ? row.name : `${row.name} ${n}`
    if (!aliasTaken(row.integration_id, alias, accountId)) {
      db.prepare('UPDATE accounts SET alias = ? WHERE id = ?').run(alias, accountId)
      return
    }
  }
}

export function deleteEntity(id: string): void {
  if (db.prepare('SELECT id FROM accounts WHERE entity_id = ?').get(id)) throw new Error('Remove or move its integrations first.')
  db.prepare('DELETE FROM entities WHERE id = ?').run(id)
}

export function placeAccount(accountId: string, entityId: string, categoryIds: string[]): void {
  if (!db.prepare('SELECT id FROM entities WHERE id = ?').get(entityId)) throw new Error('Unknown entity.')
  const ids = [...new Set(categoryIds)]
  for (const id of ids) if (!categoryName(id)) throw new Error('Unknown category.')
  db.exec('BEGIN')
  try {
    db.prepare('UPDATE accounts SET entity_id = ? WHERE id = ?').run(entityId, accountId)
    db.prepare('DELETE FROM account_categories WHERE account_id = ?').run(accountId)
    const insert = db.prepare('INSERT INTO account_categories (account_id, category_id) VALUES (?, ?)')
    for (const id of ids) insert.run(accountId, id)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/** Entity name per account id, e.g. for describing accounts to the agent. */
export function entityName(entityId: string | null): string | null {
  if (!entityId) return null
  return (db.prepare('SELECT name FROM entities WHERE id = ?').get(entityId) as { name: string } | undefined)?.name ?? null
}

// --- Accounts ------------------------------------------------------------------

interface AccountRow {
  id: string
  integration_id: string
  alias: string
  identity: string
  created_at: number
  entity_id: string | null
  settings?: string
}

export const isAccess = (value: unknown): value is Access =>
  value === 'none' || value === 'read' || value === 'write' || value === 'both' || value === 'admin'

export function parseSettings(value: unknown): AccountSettings {
  let raw: Partial<AccountSettings> = {}
  try {
    raw = JSON.parse(String(value ?? '{}')) as Partial<AccountSettings>
  } catch {
    // Unreadable settings count as none.
  }
  const claudeAccess = isAccess(raw.claudeAccess) ? raw.claudeAccess : (raw as { readOnly?: boolean }).readOnly === true ? 'read' : 'both'
  const names = (v: unknown): string[] => (Array.isArray(v) ? v.filter((n): n is string => typeof n === 'string') : [])
  const disabled = (raw.disabledTools ?? {}) as Partial<AccountSettings['disabledTools']>
  return {
    notes: raw.notes ?? '',
    claudeAccess,
    agentAccess: isAccess(raw.agentAccess) ? raw.agentAccess : 'none',
    disabledTools: { claude: names(disabled.claude), agent: names(disabled.agent) },
    values: raw.values ?? {}
  }
}

export function setAccountSettings(id: string, settings: AccountSettings): void {
  db.prepare('UPDATE accounts SET settings = ? WHERE id = ?').run(JSON.stringify(settings), id)
}

const categoriesOf = (accountId: string): string[] =>
  (db.prepare('SELECT category_id FROM account_categories WHERE account_id = ? ORDER BY rowid').all(accountId) as { category_id: string }[]).map(
    (r) => r.category_id
  ).filter((id) => categoryName(id))

function toAccount(row: AccountRow): AccountInfo {
  return {
    id: row.id,
    integrationId: row.integration_id,
    alias: row.alias,
    identity: row.identity,
    createdAt: row.created_at,
    entityId: row.entity_id ?? null,
    categoryIds: categoriesOf(row.id),
    settings: parseSettings(row.settings)
  }
}

export function listAccounts(integrationId?: string): AccountInfo[] {
  const rows = integrationId
    ? db.prepare('SELECT * FROM accounts WHERE integration_id = ? ORDER BY created_at').all(integrationId)
    : db.prepare('SELECT * FROM accounts ORDER BY created_at').all()
  return (rows as unknown as AccountRow[]).map(toAccount)
}

export function getAccount(id: string): AccountInfo | null {
  const row = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id)
  return row ? toAccount(row as unknown as AccountRow) : null
}

export function aliasTaken(integrationId: string, alias: string, exceptId?: string): boolean {
  const row = db
    .prepare('SELECT id FROM accounts WHERE integration_id = ? AND alias = ? COLLATE NOCASE AND id != ?')
    .get(integrationId, alias, exceptId ?? '')
  return row !== undefined
}

export function insertAccount(integrationId: string, alias: string, identity: string): AccountInfo {
  const account: AccountInfo = { id: randomUUID(), integrationId, alias, identity, createdAt: Date.now(), entityId: null, categoryIds: [], settings: parseSettings('{}') }
  db.prepare('INSERT INTO accounts (id, integration_id, alias, identity, created_at) VALUES (?, ?, ?, ?, ?)').run(
    account.id,
    integrationId,
    alias,
    identity,
    account.createdAt
  )
  return account
}

export function updateAccountIdentity(id: string, identity: string): void {
  db.prepare('UPDATE accounts SET identity = ? WHERE id = ?').run(identity, id)
}

export function renameAccount(id: string, alias: string): void {
  db.prepare('UPDATE accounts SET alias = ? WHERE id = ?').run(alias, id)
}

export function deleteAccount(id: string): void {
  db.prepare('DELETE FROM account_categories WHERE account_id = ?').run(id)
  db.prepare('DELETE FROM accounts WHERE id = ?').run(id)
}

export interface ConnectorRow {
  id: string
  catalogId: string
  name: string
  publisher: string
  source: string
  spec: string
  createdAt: number
}

const toConnector = (r: Record<string, unknown>): ConnectorRow => ({
  id: r.id as string,
  catalogId: r.catalog_id as string,
  name: r.name as string,
  publisher: r.publisher as string,
  source: r.source as string,
  spec: r.spec as string,
  createdAt: r.created_at as number
})

export function listConnectors(): ConnectorRow[] {
  return (db.prepare('SELECT * FROM connectors ORDER BY created_at').all() as Record<string, unknown>[]).map(toConnector)
}

export function getConnector(id: string): ConnectorRow | null {
  const row = db.prepare('SELECT * FROM connectors WHERE id = ?').get(id)
  return row ? toConnector(row as Record<string, unknown>) : null
}

export function findConnectorByCatalogId(catalogId: string): ConnectorRow | null {
  const row = db.prepare('SELECT * FROM connectors WHERE catalog_id = ?').get(catalogId)
  return row ? toConnector(row as Record<string, unknown>) : null
}

export function insertConnector(c: Omit<ConnectorRow, 'createdAt'>): void {
  db.prepare(
    'INSERT INTO connectors (id, catalog_id, name, publisher, source, spec, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(c.id, c.catalogId, c.name, c.publisher, c.source, c.spec, Date.now())
}

export function deleteConnector(id: string): void {
  db.prepare('DELETE FROM connectors WHERE id = ?').run(id)
}

/** A consistent copy of the whole database, e.g. for moving the setup to another Mac. */
export function snapshotDatabase(path: string): void {
  db.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`)
}

export function getSetting(key: string): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
  return row?.value ?? null
}

export function deleteSetting(key: string): void {
  db.prepare('DELETE FROM settings WHERE key = ?').run(key)
}

export function setSetting(key: string, value: string): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    key,
    value
  )
}

// Email agent activity. The email text stays in this local database only.
const toMailRun = (r: Record<string, unknown>): MailRun => ({
  id: r.id as number,
  sender: r.sender as string,
  subject: r.subject as string,
  status: r.status as MailRun['status'],
  summary: r.summary as string,
  costUsd: r.cost_usd as number | null,
  startedAt: r.started_at as number,
  finishedAt: r.finished_at as number | null
})

export function listMailRuns(limit: number): MailRun[] {
  return (db.prepare('SELECT * FROM mail_runs ORDER BY id DESC LIMIT ?').all(limit) as Record<string, unknown>[]).map(toMailRun)
}

export function insertMailRun(sender: string, subject: string, email = ''): number {
  const result = db
    .prepare("INSERT INTO mail_runs (sender, subject, email, status, started_at) VALUES (?, ?, ?, 'running', ?)")
    .run(sender, subject, email, Date.now())
  return Number(result.lastInsertRowid)
}

export function finishMailRun(id: number, status: 'done' | 'error', summary: string, costUsd: number | null): void {
  db.prepare('UPDATE mail_runs SET status = ?, summary = ?, cost_usd = ?, finished_at = ? WHERE id = ?').run(
    status,
    summary,
    costUsd,
    Date.now(),
    id
  )
}

/** Starts a failed email over in the same entry. */
export function restartMailRun(id: number): void {
  db.prepare(
    "UPDATE mail_runs SET status = 'running', summary = '', result = '', steps = '[]', session_id = NULL, cost_usd = NULL, finished_at = NULL, started_at = ?, attempts = attempts + 1 WHERE id = ?"
  ).run(Date.now(), id)
}

/** Failed emails that can be processed again (their text was kept), oldest first. */
export function failedMailRuns(): { id: number; email: string; summary: string; attempts: number }[] {
  return db
    .prepare("SELECT id, email, summary, attempts FROM mail_runs WHERE status = 'error' AND email != '' ORDER BY id")
    .all() as { id: number; email: string; summary: string; attempts: number }[]
}

/** The emails of processed runs, to find their messages in Mail. */
export function doneMailRunEmails(): string[] {
  return (db.prepare("SELECT email FROM mail_runs WHERE status = 'done' AND email != ''").all() as { email: string }[]).map((r) => r.email)
}

export function failRunningMailRuns(summary: string): void {
  db.prepare("UPDATE mail_runs SET status = 'error', summary = ?, finished_at = ? WHERE status = 'running'").run(summary, Date.now())
}

const parseSteps = (value: unknown): AgentStep[] => {
  try {
    return JSON.parse(String(value ?? '[]')) as AgentStep[]
  } catch {
    return []
  }
}

/** Steps so far, the full answer and the Claude session of an email run. */
export function updateMailRunDetails(id: number, details: { steps?: AgentStep[]; result?: string; sessionId?: string }): void {
  if (details.steps) db.prepare('UPDATE mail_runs SET steps = ? WHERE id = ?').run(JSON.stringify(details.steps), id)
  if (details.result !== undefined) db.prepare('UPDATE mail_runs SET result = ? WHERE id = ?').run(details.result, id)
  if (details.sessionId) db.prepare('UPDATE mail_runs SET session_id = ? WHERE id = ?').run(details.sessionId, id)
}

export function getMailRunDetail(
  id: number
): (MailRun & { email: string; steps: AgentStep[]; result: string; sessionId: string | null; chat: MailChatMessage[] }) | null {
  const row = db.prepare('SELECT * FROM mail_runs WHERE id = ?').get(id) as Record<string, unknown> | undefined
  if (!row) return null
  const chat = (db.prepare('SELECT * FROM mail_chat WHERE run_id = ? ORDER BY id').all(id) as Record<string, unknown>[]).map(
    (r): MailChatMessage => ({
      id: r.id as number,
      role: r.role as MailChatMessage['role'],
      text: r.text as string,
      steps: parseSteps(r.steps),
      status: r.status as MailChatMessage['status'],
      costUsd: r.cost_usd as number | null,
      createdAt: r.created_at as number
    })
  )
  return {
    ...toMailRun(row),
    email: (row.email as string) ?? '',
    steps: parseSteps(row.steps),
    result: (row.result as string) ?? '',
    sessionId: (row.session_id as string | null) ?? null,
    chat
  }
}

export function insertMailChat(runId: number, role: 'user' | 'assistant', text: string, status: MailChatMessage['status']): number {
  const result = db
    .prepare('INSERT INTO mail_chat (run_id, role, text, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(runId, role, text, status, Date.now())
  return Number(result.lastInsertRowid)
}

export function updateMailChat(id: number, changes: { text?: string; steps?: AgentStep[]; status?: MailChatMessage['status']; costUsd?: number | null }): void {
  if (changes.text !== undefined) db.prepare('UPDATE mail_chat SET text = ? WHERE id = ?').run(changes.text, id)
  if (changes.steps) db.prepare('UPDATE mail_chat SET steps = ? WHERE id = ?').run(JSON.stringify(changes.steps), id)
  if (changes.status) db.prepare('UPDATE mail_chat SET status = ? WHERE id = ?').run(changes.status, id)
  if (changes.costUsd !== undefined) db.prepare('UPDATE mail_chat SET cost_usd = ? WHERE id = ?').run(changes.costUsd, id)
}

export function failRunningMailChats(text: string): void {
  db.prepare("UPDATE mail_chat SET status = 'error', text = ? WHERE status = 'running'").run(text)
}

/** Newest first. Every keyword must appear in the subject, sender, summary or email text (case-insensitive). */
export function searchMailRuns(query: string, offset: number, limit: number): { runs: MailRun[]; total: number } {
  const words = query.trim().split(/\s+/).filter(Boolean)
  const where = words.length
    ? 'WHERE ' + words.map(() => "(subject LIKE ? ESCAPE '\\' OR sender LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\')").join(' AND ')
    : ''
  const params = words.flatMap((w) => {
    const like = `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
    return [like, like, like, like]
  })
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM mail_runs ${where}`).get(...params) as { n: number }).n
  const rows = db.prepare(`SELECT id, sender, subject, status, summary, cost_usd, started_at, finished_at FROM mail_runs ${where} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset)
  return { runs: (rows as Record<string, unknown>[]).map(toMailRun), total }
}

/** Records a Message-ID; returns false when it was already recorded, so each email is handled once. */
export function markMailSeen(messageId: string): boolean {
  const now = Date.now()
  // Mail can re-run rules on old messages; a month of IDs covers that.
  db.prepare('DELETE FROM mail_seen WHERE seen_at < ?').run(now - 30 * 24 * 60 * 60_000)
  return db.prepare('INSERT OR IGNORE INTO mail_seen (message_id, seen_at) VALUES (?, ?)').run(messageId, now).changes > 0
}

export function isMailSeen(messageId: string): boolean {
  return db.prepare('SELECT 1 FROM mail_seen WHERE message_id = ?').get(messageId) !== undefined
}
