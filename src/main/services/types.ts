import type { z } from 'zod'
import type { SettingDef, SettingOption } from '@shared/types'

/** Authorized HTTP client for one connected account. Refreshes tokens transparently. */
export interface ApiClient {
  json<T = unknown>(url: string, init?: RequestInit): Promise<T>
  text(url: string, init?: RequestInit): Promise<string>
  /** Local folder accounts: the folder's real path. */
  folder?(): string
  /** The account's app-specific settings (see ServiceSetting), by key. */
  settings?: Record<string, string>
}

/** An app-specific account setting and where its choices come from. */
export interface ServiceSetting {
  def: SettingDef
  /** Choices to pick from; parentId opens a folder. */
  options?(api: ApiClient, parentId?: string): Promise<SettingOption[]>
  /** Looks up a pasted link or id. */
  resolve?(api: ApiClient, id: string): Promise<SettingOption>
  /** How the chosen value is described to Claude; null for nothing. Default: "only <value>". */
  note?(values: Record<string, string>): string | null
}

export interface ServiceTool<S extends z.ZodRawShape = z.ZodRawShape> {
  /** Tool name exposed over MCP, e.g. `calendar_list_events`. */
  name: string
  title: string
  description: string
  input: S
  readOnly: boolean
  /** Admin (sensitive): deletes, shares, overwrites or sends data elsewhere. Needs admin access. */
  sensitive?: boolean
  run(args: z.infer<z.ZodObject<S>>, api: ApiClient): Promise<unknown>
}

/** Browser sign-in through one of the OAuth providers in `src/main/oauth`. */
export interface OAuthAuth {
  type: 'oauth'
  provider: string
  scopes: string[]
}

/** A single API key pasted by the user. */
export interface ApiKeyAuth {
  type: 'apiKey'
  label: string
  helpUrl: string
  headers(key: string): Record<string, string>
  /** Validates the key and returns a name for the account (e.g. the company). */
  identify(api: ApiClient): Promise<string>
}

/** A folder on this Mac, chosen by the user; nothing to sign in to. */
export interface FolderAuth {
  type: 'folder'
}

/**
 * A built-in service with hand-written tools. To add one, create a file in this
 * folder exporting a ServiceDefinition and add it to the list in `index.ts`.
 * Apps without a built-in service are connected through the MCP Registry instead
 * (see `src/main/connectors`).
 */
export interface ServiceDefinition {
  id: string
  name: string
  publisher: string
  description: string
  auth: OAuthAuth | ApiKeyAuth | FolderAuth
  tools: ServiceTool[]
  settings?: ServiceSetting[]
}

export function defineTool<S extends z.ZodRawShape>(tool: ServiceTool<S>): ServiceTool {
  return tool as unknown as ServiceTool
}
