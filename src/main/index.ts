import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { Server } from 'node:http'
import { mkdir } from 'node:fs/promises'
import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, shell } from 'electron'
import * as accounts from './accounts'
import { findClaudeCli, readRegistration, registerWithClaude, setupCommand } from './claude'
import * as db from './db'
import { getSecret, setSecret } from './keychain'
import { setCallbackBase } from './connectors/oauth'
import { disconnectAll } from './connectors/upstream'
import * as mailAgent from './mail/agent'
import { filesFolder, setFilesFolder } from './mail/files'
import { mcpEvents, startMcpServer } from './mcp/server'
import { getProvider, listProviders } from './oauth'
import { installKeepAlive } from './keepalive'
import { hubEvents } from './status'
import { applyPendingImport, exportSetup, finishImport, importSetup } from './setup'
import type { AddTarget, HubState, MailAgentChanges, Placement, ServerStatus } from '@shared/types'

const DEFAULT_PORT = 47821

let window: BrowserWindow | null = null
let httpServer: Server | null = null
let serverStatus: ServerStatus = { running: false, url: '' }
let bearerToken = ''
let lastClient: { name: string; at: number } | null = null

async function buildState(): Promise<HubState> {
  const registration = await readRegistration(serverStatus.url, bearerToken)
  return {
    server: serverStatus,
    integrations: accounts
      .listIntegrations()
      .map(accounts.integrationInfo)
      .filter((i) => i.accounts.length > 0),
    entities: db.listEntities(),
    categories: db.listCategories(),
    providers: listProviders().map((p) => ({
      id: p.id,
      name: p.name,
      configured: p.isConfigured(),
      setupUrl: p.setupUrl
    })),
    claude: {
      cliPath: await findClaudeCli(),
      registered: registration.registered,
      registrationOutdated: registration.outdated,
      lastClient,
      setupCommand: setupCommand(serverStatus.url, bearerToken)
    },
    mailAgent: await mailAgent.mailAgentStatus()
  }
}

async function broadcast(): Promise<void> {
  if (window && !window.isDestroyed()) window.webContents.send('state-changed', await buildState())
}

let broadcastTimer: NodeJS.Timeout | null = null
function broadcastSoon(): void {
  if (broadcastTimer) return
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null
    void broadcast()
  }, 200)
}

/**
 * The token Claude's registration holds. A new one would lock Claude out, so it is never replaced:
 * a copy in the database covers a Keychain that is locked or slow right after login.
 */
async function ensureBearerToken(): Promise<string> {
  const saved = db.getSetting('mcp_bearer_token')
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const token = getSecret('mcp-bearer-token')
      if (token) {
        if (token !== saved) db.setSetting('mcp_bearer_token', token)
        return token
      }
      break
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 2_000))
    }
  }
  if (saved) return saved
  const token = randomBytes(32).toString('hex')
  db.setSetting('mcp_bearer_token', token)
  try {
    setSecret('mcp-bearer-token', token)
  } catch {
    // The database copy is enough.
  }
  return token
}

const port = (): number => Number(db.getSetting('port') ?? DEFAULT_PORT)

async function startServer(): Promise<void> {
  const url = `http://127.0.0.1:${port()}/mcp`
  try {
    httpServer = await startMcpServer(port(), bearerToken)
    serverStatus = { running: true, url }
    setCallbackBase(`http://127.0.0.1:${port()}`)
    // If the server ever stops listening, start it again.
    httpServer.on('close', () => {
      serverStatus = { running: false, url, error: 'The MCP server stopped; restarting…' }
      broadcastSoon()
      if (!quitting) setTimeout(() => void startServer(), 2_000)
    })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    serverStatus = {
      running: false,
      url,
      error: code === 'EADDRINUSE' ? `Port ${port()} is already in use. Retrying…` : (error as Error).message
    }
    // E.g. the port is still held by a hub that is shutting down: keep trying.
    if (!quitting) setTimeout(() => void startServer().then(broadcast), 5_000)
  }
}

let quitting = false

function registerIpc(): void {
  ipcMain.handle('get-state', () => buildState())
  ipcMain.handle('search-catalog', (_e, query: string) => accounts.searchCatalog(query))
  ipcMain.handle('add-account', (_e, target: AddTarget, alias: string, values: Record<string, string>, placement?: Placement) =>
    accounts.addAccount(target, alias, values, placement)
  )
  const changed = <T,>(action: () => T): T => {
    const result = action()
    hubEvents.emit('changed')
    return result
  }
  ipcMain.handle('create-entity', (_e, name: string) => changed(() => db.createEntity(String(name ?? ''))))
  ipcMain.handle('rename-entity', (_e, id: string, name: string) => changed(() => db.renameEntity(id, String(name ?? ''))))
  ipcMain.handle('delete-entity', (_e, id: string) => changed(() => db.deleteEntity(id)))
  ipcMain.handle('move-account', (_e, id: string, placement: Placement) => accounts.moveAccount(id, placement))
  ipcMain.handle('update-account-settings', (_e, id: string, changes: Parameters<typeof accounts.updateAccountSettings>[1]) =>
    accounts.updateAccountSettings(id, changes)
  )
  ipcMain.handle('list-account-tools', async (_e, id: string) => {
    const integrationId = db.getAccount(id)?.integrationId ?? ''
    return (await accounts.listAccountTools(id)).map((t) => ({ ...t, agentUse: mailAgent.agentToolUse(integrationId, t.name) }))
  })
  ipcMain.handle('resolve-setting-item', (_e, id: string, key: string, linkOrId: string) => accounts.resolveSettingItem(id, key, String(linkOrId ?? '')))
  ipcMain.handle('setting-options', (_e, id: string, key: string, parentId?: string) => accounts.settingOptions(id, key, parentId))
  ipcMain.handle('cancel-authorization', () => accounts.cancelAuthorization())
  ipcMain.handle('reconnect-account', (_e, id: string) => accounts.reconnectAccount(id))
  ipcMain.handle('rename-account', (_e, id: string, alias: string) => accounts.renameAccount(id, alias))
  ipcMain.handle('remove-account', (_e, id: string) => accounts.removeAccount(id))
  ipcMain.handle('set-provider-credentials', async (_e, providerId: string, clientId: string, secret: string) => {
    if (!clientId.trim() || !secret.trim()) throw new Error('Client ID and client secret are required.')
    getProvider(providerId).setCredentials(clientId, secret)
    await broadcast()
  })
  ipcMain.handle('register-with-claude', async () => {
    if (!serverStatus.running) throw new Error('The MCP server is not running.')
    await registerWithClaude(serverStatus.url, bearerToken)
    await broadcast()
  })
  ipcMain.handle('copy-text', (_e, text: string) => clipboard.writeText(text))
  ipcMain.handle('open-external', (_e, url: string) => {
    if (!/^https:\/\//.test(url)) throw new Error('Only https links can be opened.')
    return shell.openExternal(url)
  })
  ipcMain.handle('update-mail-agent', (_e, changes: MailAgentChanges) => mailAgent.updateMailAgent(changes))
  ipcMain.handle('choose-files-folder', async () => {
    const options = {
      title: 'Folder for saved attachments and email PDFs',
      defaultPath: filesFolder(),
      properties: ['openDirectory', 'createDirectory'] as ('openDirectory' | 'createDirectory')[]
    }
    const picked = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    if (picked.canceled || !picked.filePaths[0]) return
    setFilesFolder(picked.filePaths[0])
    await broadcast()
  })
  ipcMain.handle('choose-folder', async (_e, allowFiles?: boolean) => {
    const options = {
      title: allowFiles ? 'Folder or file Claude may use' : 'Folder Claude may use',
      properties: ['openDirectory', 'createDirectory', ...(allowFiles ? ['openFile'] : [])] as ('openDirectory' | 'createDirectory' | 'openFile')[]
    }
    const picked = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    return picked.canceled ? null : (picked.filePaths[0] ?? null)
  })
  ipcMain.handle('show-files-folder', async () => {
    await mkdir(filesFolder(), { recursive: true })
    await shell.openPath(filesFolder())
  })
  ipcMain.handle('install-mail-script', () => mailAgent.installMailScript())
  ipcMain.handle('process-selected-email', () => mailAgent.processSelectedEmail())
  ipcMain.handle('scan-unread-emails', () =>
    mailAgent.scanUnreadEmails(async (count) => {
      const options = {
        type: 'question' as const,
        buttons: [`Process ${count} emails`, 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        message: `${count} unread emails in the inbox were not processed on this Mac.`,
        detail: 'The email agent handles each one, oldest first, and marks it as read when done.'
      }
      const picked = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options)
      return picked.response === 0
    })
  )
  ipcMain.handle('export-setup', async (_e, password: string) => {
    const stamp = new Date().toLocaleDateString('sv-SE')
    const options = {
      title: 'Export setup',
      defaultPath: join(app.getPath('documents'), `Personal MCP Hub setup ${stamp}.hubsetup`),
      filters: [{ name: 'Hub setup', extensions: ['hubsetup'] }]
    }
    const picked = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options)
    if (picked.canceled || !picked.filePath) return null
    await exportSetup(picked.filePath, String(password ?? ''))
    return picked.filePath
  })
  ipcMain.handle('import-setup', async (_e, password: string) => {
    const options = {
      title: 'Import setup',
      properties: ['openFile'] as 'openFile'[],
      filters: [{ name: 'Hub setup', extensions: ['hubsetup'] }]
    }
    const picked = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    const file = picked.canceled ? undefined : picked.filePaths[0]
    if (!file) return false
    const confirm = {
      type: 'warning' as const,
      buttons: ['Replace and restart', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      message: "Replace this Mac's setup with the imported one?",
      detail:
        'Entities, accounts, sign-ins, settings and email history on this Mac are replaced (the old database is kept as a backup). ' +
        'The hub restarts. The email agent stays off on this Mac until you switch it on, so two Macs never handle the same emails.'
    }
    const answer = window ? await dialog.showMessageBox(window, confirm) : await dialog.showMessageBox(confirm)
    if (answer.response !== 0) return false
    await importSetup(file, String(password ?? ''))
    app.relaunch()
    quitting = true
    setTimeout(() => app.exit(0), 300)
    return true
  })
  ipcMain.handle('retry-failed-mail-runs', () => mailAgent.retryFailedMailRuns())
  ipcMain.handle('retry-mail-run', (_e, id: number) => mailAgent.retryMailRun(Number(id)))
  ipcMain.handle('set-claude-token', (_e, token: string) => mailAgent.setClaudeToken(String(token ?? '')))
  ipcMain.handle('get-mail-run', (_e, id: number) => mailAgent.mailRunDetail(Number(id)))
  ipcMain.handle('send-mail-chat', (_e, id: number, text: string) => mailAgent.sendMailChat(Number(id), String(text ?? '')))
  ipcMain.handle('search-mail-runs', (_e, query: string, page: number, pageSize: number) => {
    const size = Math.min(Math.max(1, Math.floor(pageSize) || 10), 100)
    return db.searchMailRuns(String(query ?? ''), Math.max(0, Math.floor(page) - 1) * size, size)
  })
}

/** Shows a processed email in the window, e.g. when its link in a task is opened. */
function openRun(id: number): void {
  if (!window) createWindow()
  const target = window!
  const send = (): void => target.webContents.send('open-run', id)
  if (target.webContents.isLoading()) target.webContents.once('did-finish-load', send)
  else send()
  target.show()
  app.focus({ steal: true })
  target.focus()
}

function createWindow(): void {
  window = new BrowserWindow({
    width: 720,
    height: 800,
    minWidth: 520,
    minHeight: 560,
    title: 'Personal MCP Hub',
    titleBarStyle: 'hiddenInset',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1c1c1e' : '#f6f6f4',
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    }
  })
  window.once('ready-to-show', () => window?.show())
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  window.on('closed', () => (window = null))

  if (process.env.ELECTRON_RENDERER_URL) void window.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void window.loadFile(join(__dirname, '../renderer/index.html'))
}

// One failing connector or email must never take the MCP server down with it.
process.on('uncaughtException', (error) => console.error('Uncaught exception:', error))
process.on('unhandledRejection', (reason) => console.error('Unhandled rejection:', reason))

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!window) createWindow()
    window?.show()
    window?.focus()
  })

  app.whenReady().then(async () => {
    const imported = await applyPendingImport(app.getPath('userData')).catch((error) => {
      console.error('Imported setup not applied:', error)
      return null
    })
    db.openDatabase(app.getPath('userData'))
    if (imported) finishImport(imported)
    bearerToken = await ensureBearerToken()
    const savedClient = db.getSetting('last_client')
    lastClient = savedClient ? JSON.parse(savedClient) : null

    hubEvents.on('changed', broadcastSoon)
    mcpEvents.on('request', ({ clientName }: { clientName?: string }) => {
      lastClient = { name: clientName ?? lastClient?.name ?? 'MCP client', at: Date.now() }
      db.setSetting('last_client', JSON.stringify(lastClient))
      broadcastSoon()
    })
    mcpEvents.on('open-run', openRun)

    registerIpc()
    await startServer()
    createWindow()
    await installKeepAlive(port()).catch((error) => console.error('Keep-alive not installed:', error))
    await mailAgent
      .startMailAgent(app.getPath('userData'), { url: `http://127.0.0.1:${port()}/mcp`, token: bearerToken })
      .catch((error) => console.error('Email agent did not start:', error))
    accounts.warmUpConnectors()
    // Keep sign-ins alive and find expired ones early: shortly after start, then every 6 hours.
    setTimeout(() => void accounts.checkSignIns(), 60_000)
    setInterval(() => void accounts.checkSignIns(), 6 * 60 * 60_000)
    // Connectors that dropped (e.g. offline for a while) reconnect without waiting for a tool call.
    setInterval(() => accounts.warmUpConnectors(), 5 * 60_000)

    app.on('activate', () => {
      if (!window) createWindow()
    })
  })

  // Keep running when the window is closed so the MCP server stays available.
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('before-quit', () => {
    quitting = true
    disconnectAll()
    mailAgent.stopMailAgent()
    httpServer?.close()
  })
}
