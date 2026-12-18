import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { app } from 'electron'
import * as db from './db'
import { deleteSecret, listSecrets, setSecret } from './keychain'

/**
 * Moves this Mac's whole setup (entities, accounts and their sign-ins, settings, email history and
 * private additions) to another Mac as one password-encrypted file. It is never part of the code.
 */

const FORMAT = 'personal-mcp-hub-setup'
const KDF = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }
const PENDING_DB = 'hub.db.import'
const PENDING_INFO = 'setup-import.json'

interface SetupFile {
  format: typeof FORMAT
  version: 1
  salt: string
  iv: string
  tag: string
  data: string
}

interface SetupContent {
  createdAt: number
  home: string
  appVersion: string
  db: string
  secrets: { key: string; value: string }[]
  private: { name: string; content: string }[]
}

export const privateDir = (): string => join(app.getPath('userData'), 'private')

const key = (password: string, salt: Buffer): Buffer => scryptSync(password, salt, 32, KDF)

function checkPassword(password: string): void {
  if (password.length < 8) throw new Error('Use a password of at least 8 characters.')
}

async function privateFiles(): Promise<{ name: string; content: string }[]> {
  if (!existsSync(privateDir())) return []
  const names = (await readdir(privateDir())).filter((n) => n.endsWith('.ts'))
  return Promise.all(names.map(async (name) => ({ name, content: await readFile(join(privateDir(), name), 'utf8') })))
}

/** Writes the setup to `file`, encrypted with `password` (AES-256-GCM, key from scrypt). */
export async function exportSetup(file: string, password: string): Promise<void> {
  checkPassword(password)
  const snapshot = join(tmpdir(), `hub-export-${randomBytes(6).toString('hex')}.db`)
  try {
    db.snapshotDatabase(snapshot)
    const content: SetupContent = {
      createdAt: Date.now(),
      home: homedir(),
      appVersion: app.getVersion(),
      db: (await readFile(snapshot)).toString('base64'),
      secrets: listSecrets(),
      private: await privateFiles()
    }
    const salt = randomBytes(16)
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key(password, salt), iv)
    const data = Buffer.concat([cipher.update(gzipSync(JSON.stringify(content))), cipher.final()])
    const out: SetupFile = {
      format: FORMAT,
      version: 1,
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64')
    }
    await writeFile(file, JSON.stringify(out), { mode: 0o600 })
  } finally {
    await rm(snapshot, { force: true })
  }
}

async function readSetup(file: string, password: string): Promise<SetupContent> {
  let parsed: SetupFile
  try {
    parsed = JSON.parse(await readFile(file, 'utf8')) as SetupFile
  } catch {
    throw new Error('This is not a Personal MCP Hub setup file.')
  }
  if (parsed.format !== FORMAT) throw new Error('This is not a Personal MCP Hub setup file.')
  if (parsed.version !== 1) throw new Error('This setup file comes from a newer version of the hub. Update the hub first.')
  try {
    const decipher = createDecipheriv('aes-256-gcm', key(password, Buffer.from(parsed.salt, 'base64')), Buffer.from(parsed.iv, 'base64'))
    decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'))
    const plain = Buffer.concat([decipher.update(Buffer.from(parsed.data, 'base64')), decipher.final()])
    return JSON.parse(gunzipSync(plain).toString('utf8')) as SetupContent
  } catch {
    throw new Error('Wrong password, or the setup file is damaged.')
  }
}

/** Paths under the other Mac's home folder point into this Mac's home folder. */
const movePaths = (value: string, from: string): string =>
  from && from !== homedir() ? value.split(`${from}/`).join(`${homedir()}/`) : value

/**
 * Checks the file and password, then stages the setup: the database is swapped in at the next start
 * (see applyPendingImport) and the Keychain gets the imported sign-ins. The caller restarts the app.
 */
export async function importSetup(file: string, password: string): Promise<void> {
  const content = await readSetup(file, password)
  const dir = app.getPath('userData')
  await writeFile(join(dir, PENDING_DB), Buffer.from(content.db, 'base64'), { mode: 0o600 })
  await writeFile(join(dir, PENDING_INFO), JSON.stringify({ home: content.home, createdAt: content.createdAt }))
  if (content.private.length) {
    await mkdir(privateDir(), { recursive: true })
    for (const f of content.private) {
      if (/^[\w.-]+\.ts$/.test(f.name)) await writeFile(join(privateDir(), f.name), f.content)
    }
  }
  // This Mac's sign-ins are replaced by the imported ones.
  for (const s of listSecrets()) deleteSecret(s.key)
  for (const s of content.secrets) setSecret(s.key, movePaths(s.value, content.home))
}

/** Swaps in an imported database before it is opened. Call at start, before db.openDatabase. */
export async function applyPendingImport(dir: string): Promise<{ home: string } | null> {
  const pending = join(dir, PENDING_DB)
  if (!existsSync(pending)) return null
  const current = join(dir, 'hub.db')
  if (existsSync(current)) await rename(current, join(dir, `hub.db.before-import-${Date.now()}`))
  for (const extra of ['hub.db-wal', 'hub.db-shm', 'hub.db-journal']) await rm(join(dir, extra), { force: true })
  await rename(pending, current)
  const info = JSON.parse(await readFile(join(dir, PENDING_INFO), 'utf8').catch(() => '{}')) as { home?: string }
  await rm(join(dir, PENDING_INFO), { force: true })
  return { home: info.home ?? '' }
}

/**
 * After the imported database is open: fixes folder paths and leaves the email agent off, so two Macs
 * never process the same emails. "Scan unread emails" or switching it on picks up from there.
 */
export function finishImport(imported: { home: string }): void {
  for (const key of ['files_folder']) {
    const value = db.getSetting(key)
    if (value) db.setSetting(key, movePaths(value, imported.home))
  }
  db.setSetting('mail_enabled', '0')
  db.deleteSetting('last_client')
  db.setSetting('setup_imported_at', String(Date.now()))
}
