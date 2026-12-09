/// <reference types="vite/client" />
import type { ServiceTool } from './services/types'

/** An email agent permission: what it may do and the hub tools that needs. */
export interface MailDestination {
  id: string
  name: string
  tools: string[]
  /** Added in the chat about a processed email, where the user is there to steer. */
  chatTools?: string[]
  /** Needs no connected account. */
  local?: boolean
}

/**
 * Personal additions that stay on your machine: put files exporting `extension` into
 * src/main/private/ (ignored by git) and they are built into your copy of the hub.
 */
export interface HubExtension {
  /** Extra tools for the Google Sheets integration, e.g. for one team sheet. */
  sheetsTools?: ServiceTool[]
  /**
   * A Google OAuth client built into your copy of the app, so people using your build can sign in
   * with Google without creating their own client. Never commit it: keep it in src/main/private/.
   */
  googleClient?: { clientId: string; clientSecret: string }
  /** Extra email agent permissions; one with a built-in id adds its tools to that one. */
  mailDestinations?: MailDestination[]
}

const modules = import.meta.glob<{ extension?: HubExtension }>('./private/*.ts', { eager: true })

export const extensions: HubExtension[] = Object.values(modules)
  .map((m) => m.extension)
  .filter((e): e is HubExtension => !!e)
