// Types shared between the main process and the renderer.

/** One input the user fills in when connecting an account (API key, header, env variable…). */
export interface SetupField {
  key: string
  label: string
  description?: string
  secret: boolean
  required: boolean
  defaultValue?: string
  /** "folder": a path on this Mac, picked with a Choose… button. */
  kind?: 'folder'
}

/** How an integration connects: browser sign-in, a form of fields, or nothing at all. */
export interface SetupInfo {
  auth: 'oauth' | 'fields' | 'none'
  fields: SetupField[]
  /** Native OAuth provider whose client credentials must be configured first (e.g. "google"). */
  provider?: string
  helpUrl?: string
  note?: string
}

/** A connectable app, either built in or found in the MCP Registry. */
export interface CatalogEntry {
  id: string
  name: string
  publisher: string
  description: string
  official: boolean
  /** "Built in", "Remote", "npm" or "PyPI". */
  source: string
  setup: SetupInfo
  unsupportedReason?: string
}

export interface AccountInfo {
  id: string
  integrationId: string
  alias: string
  /** Email, company or server the account belongs to. */
  identity: string
  createdAt: number
  /** Entity (e.g. Work, Private) the account is filed under; null when not filed. */
  entityId: string | null
  /** What the account is used as, e.g. To-Do List and Data Storage; can be several. */
  categoryIds: string[]
  settings: AccountSettings
  error?: string
}

/**
 * What an AI may do with an account: nothing, only read, only write, both, or everything including
 * the admin (sensitive) tools that delete, share or overwrite.
 */
export type Access = 'none' | 'read' | 'write' | 'both' | 'admin'

/** Per-account settings every integration has, plus app-specific values. */
export interface AccountSettings {
  /** Told to Claude with the account, e.g. "Use for client work only". */
  notes: string
  /** What Claude Code (in the terminal and other MCP clients) may do with this account. */
  claudeAccess: Access
  /** What the email agent may do with this account. */
  agentAccess: Access
  /** Single tools switched off for this account, on top of the access above (hub tool names). */
  disabledTools: { claude: string[]; agent: string[] }
  /** App-specific settings by key (see SettingDef), each with "<key>Name" for display. */
  values: Record<string, string>
}

/** One tool an account offers, for switching it on or off per account. */
export interface ToolInfo {
  /** Hub tool name, e.g. calendar_create_event. */
  name: string
  title: string
  description: string
  /** Only reads; every other tool counts as writing. */
  readOnly: boolean
  /** Admin (sensitive): deletes, shares or overwrites; needs admin access. */
  sensitive: boolean
  /** When the email agent can use it: on every email, only in the chat about an email, or never. */
  agentUse: 'auto' | 'chat' | 'never'
}

/** An app-specific account setting, e.g. the Drive folder or default task list. */
export interface SettingDef {
  key: string
  label: string
  description: string
  /** choice: pick from a list; drive-item: browse Google Drive; local-path: a folder or file on this Mac. */
  kind: 'choice' | 'drive-item' | 'local-path'
  /** For drive-item and local-path: what may be chosen. */
  accept?: 'folder' | 'file' | 'both'
  /** Shown when nothing is chosen, e.g. "Whole Drive". */
  emptyLabel: string
}

export interface SettingOption {
  id: string
  label: string
  /** For folders: can be opened to see subfolders. */
  hasChildren?: boolean
  /** false for groupings that can be opened but not chosen, e.g. "Shared with me". */
  selectable?: boolean
  kind?: 'folder' | 'file'
}

/** A company, project or part of life that accounts belong to, e.g. "Work" or "Private". */
export interface EntityInfo {
  id: string
  name: string
}

/** What an integration is used as. The set is fixed, so Claude always knows what each one means. */
export interface CategoryInfo {
  id: string
  name: string
  /** What the category means, told to Claude. */
  description: string
}

/** Where an account is filed: one entity, one or more categories. */
export interface Placement {
  entityId: string
  categoryIds: string[]
}

export interface IntegrationInfo {
  id: string
  name: string
  publisher: string
  source: string
  setup: SetupInfo
  canReconnect: boolean
  toolCount: number | null
  /** App-specific settings each account can have. */
  settings: SettingDef[]
  accounts: AccountInfo[]
}

export interface ServerStatus {
  running: boolean
  url: string
  error?: string
}

export interface ClaudeStatus {
  cliPath: string | null
  registered: boolean
  registrationOutdated: boolean
  lastClient: { name: string; at: number } | null
  setupCommand: string
}

export interface ProviderStatus {
  id: string
  name: string
  configured: boolean
  setupUrl: string
}

/** One incoming email the agent handled. */
export interface MailRun {
  id: number
  sender: string
  subject: string
  status: 'running' | 'done' | 'error'
  /** Claude's one-line result, or the error. */
  summary: string
  costUsd: number | null
  startedAt: number
  finishedAt: number | null
}

/** One thing the agent did: a note it wrote or a tool it called. */
export interface AgentStep {
  kind: 'text' | 'tool'
  text?: string
  /** Hub tool name, e.g. tasks_create_task. */
  tool?: string
  /** Tool arguments as JSON. */
  input?: string
  output?: string
  isError?: boolean
}

export interface MailChatMessage {
  id: number
  role: 'user' | 'assistant'
  text: string
  steps: AgentStep[]
  status: 'running' | 'done' | 'error'
  costUsd: number | null
  createdAt: number
}

/** A processed email with everything about it, for its detail page. */
export interface MailRunDetail extends MailRun {
  /** The email as the agent got it; empty for emails processed before it was kept. */
  email: string
  steps: AgentStep[]
  /** The agent's full final answer. */
  result: string
  chat: MailChatMessage[]
  /** A chat reply is being written. */
  chatBusy: boolean
}

/** Something the email agent may use: a connected app (id = integration id) or a local ability. */
export interface MailDestination {
  id: string
  name: string
  /** Needs no connected account (e.g. saving files); shown in the agent's own settings. */
  local: boolean
  connected: boolean
  selected: boolean
}

export interface MailAgentStatus {
  enabled: boolean
  /** The user's instructions for the agent. */
  prompt: string
  defaultPrompt: string
  /** Claude model alias; "" uses Claude Code's default. */
  model: string
  destinations: MailDestination[]
  /** Where attachments and email PDFs are saved. */
  filesFolder: string
  /** Whether the Mail rule script is installed. */
  scriptInstalled: boolean
  /** Processed emails are marked as read in Mail. */
  markRead: boolean
  /** A long-lived Claude token is set for the agent's runs. */
  hasClaudeToken: boolean
  /** The last runs failed because Claude Code is signed out. */
  signedOut: boolean
  /** Failed emails that can be processed again. */
  failedCount: number
  busy: boolean
  /** "Scan unread emails" is looking through Mail. */
  scanning: boolean
  queued: number
  runs: MailRun[]
}

export type MailAgentChanges = Partial<{ enabled: boolean; prompt: string; model: string; destinations: string[]; markRead: boolean }>

export interface HubState {
  server: ServerStatus
  integrations: IntegrationInfo[]
  entities: EntityInfo[]
  categories: CategoryInfo[]
  providers: ProviderStatus[]
  claude: ClaudeStatus
  mailAgent: MailAgentStatus
}

/** Either a catalog entry to install or an existing integration to add another account to. */
export type AddTarget = { catalogId: string } | { integrationId: string }

export interface HubApi {
  getState(): Promise<HubState>
  onStateChanged(listener: (state: HubState) => void): () => void
  /** A processed email's link was opened: show that email. */
  onOpenRun(listener: (runId: number) => void): () => void
  searchCatalog(query: string): Promise<CatalogEntry[]>
  addAccount(target: AddTarget, alias: string, values: Record<string, string>, placement?: Placement): Promise<AccountInfo>
  /** Opens a folder picker (or folder-or-file picker); null when cancelled. */
  chooseFolder(allowFiles?: boolean): Promise<string | null>
  /** Looks up a pasted Drive link or id for a setting. */
  resolveSettingItem(accountId: string, key: string, linkOrId: string): Promise<SettingOption>
  createEntity(name: string): Promise<EntityInfo>
  renameEntity(id: string, name: string): Promise<void>
  /** Only an entity without accounts can be deleted. */
  deleteEntity(id: string): Promise<void>
  moveAccount(accountId: string, placement: Placement): Promise<void>
  updateAccountSettings(accountId: string, changes: Partial<Omit<AccountSettings, 'values'>> & { values?: Record<string, string> }): Promise<void>
  /** Every tool the account's app offers; may start the app's server. */
  listAccountTools(accountId: string): Promise<ToolInfo[]>
  /** Choices for an app-specific setting; parentId opens a folder. */
  settingOptions(accountId: string, key: string, parentId?: string): Promise<SettingOption[]>
  cancelAuthorization(): Promise<void>
  reconnectAccount(accountId: string): Promise<void>
  renameAccount(accountId: string, alias: string): Promise<void>
  removeAccount(accountId: string): Promise<void>
  setProviderCredentials(providerId: string, clientId: string, clientSecret: string): Promise<void>
  registerWithClaude(): Promise<void>
  copyText(text: string): Promise<void>
  openExternal(url: string): Promise<void>
  updateMailAgent(changes: MailAgentChanges): Promise<void>
  chooseFilesFolder(): Promise<void>
  showFilesFolder(): Promise<void>
  installMailScript(): Promise<void>
  processSelectedEmail(): Promise<void>
  /** Processes every unread inbox email not handled on this Mac yet; resolves with how many were queued. */
  scanUnreadEmails(): Promise<number>
  /** Saves the whole setup as a password-encrypted file; resolves with its path, or null when cancelled. */
  exportSetup(password: string): Promise<string | null>
  /** Replaces this Mac's setup with an exported one and restarts; resolves false when cancelled. */
  importSetup(password: string): Promise<boolean>
  /** Processes all failed emails again; resolves with how many were queued. */
  retryFailedMailRuns(): Promise<number>
  retryMailRun(id: number): Promise<void>
  /** Saves a long-lived Claude token for the agent ("" removes it). */
  setClaudeToken(token: string): Promise<void>
  /** Processed emails matching all keywords, newest first; page starts at 1. */
  searchMailRuns(query: string, page: number, pageSize: number): Promise<{ runs: MailRun[]; total: number }>
  getMailRun(id: number): Promise<MailRunDetail | null>
  /** Sends a chat message about a processed email; resolves when the agent has answered. */
  sendMailChat(id: number, text: string): Promise<void>
}
