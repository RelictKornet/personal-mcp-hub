import { randomBytes } from 'node:crypto'
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js'

/** OAuth state for one connector account, persisted in the Keychain. */
export interface StoredOAuth {
  client?: OAuthClientInformationMixed
  tokens?: OAuthTokens
  verifier?: string
}

// Remote MCP servers redirect back to the hub's own HTTP server, so the redirect
// URI stays fixed for dynamic client registration.
let callbackBase = ''

export function setCallbackBase(origin: string): void {
  callbackBase = origin
}

const redirectUrl = (): string => `${callbackBase}/oauth/callback`

const waiting = new Map<string, (params: URLSearchParams) => void>()

/** Called by the hub's HTTP server; returns false for unknown state values. */
export function handleOAuthCallback(params: URLSearchParams): boolean {
  const state = params.get('state') ?? ''
  const resolve = waiting.get(state)
  if (!resolve) return false
  waiting.delete(state)
  resolve(params)
  return true
}

export function waitForCallback(state: string, signal: AbortSignal, timeoutMs = 5 * 60_000): Promise<URLSearchParams> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('Sign-in timed out.')), timeoutMs)
    const finish = (error?: Error, params?: URLSearchParams): void => {
      clearTimeout(timer)
      waiting.delete(state)
      if (error) reject(error)
      else resolve(params!)
    }
    signal.addEventListener('abort', () => finish(new Error('Sign-in cancelled.')), { once: true })
    waiting.set(state, (params) => finish(undefined, params))
  })
}

/**
 * OAuth client for remote MCP servers (dynamic client registration + PKCE),
 * driven by the MCP SDK. It never opens the browser itself: it records the
 * authorization URL so the caller can decide whether an interactive sign-in is allowed.
 */
export class HubOAuthProvider implements OAuthClientProvider {
  authorizationUrl?: URL
  lastState?: string
  // When tokens were last saved; a failure reported right after a successful refresh is stale.
  private savedAt = 0

  constructor(
    private readonly store: StoredOAuth,
    private readonly persist: () => void
  ) {}

  get redirectUrl(): string {
    return redirectUrl()
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'Personal MCP Hub',
      redirect_uris: [redirectUrl()],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none'
    }
  }

  state(): string {
    this.lastState = randomBytes(16).toString('base64url')
    return this.lastState
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    return this.store.client
  }

  saveClientInformation(info: OAuthClientInformationMixed): void {
    this.store.client = info
    this.persist()
  }

  tokens(): OAuthTokens | undefined {
    return this.store.tokens
  }

  saveTokens(tokens: OAuthTokens): void {
    this.store.tokens = tokens
    this.savedAt = Date.now()
    this.persist()
  }

  redirectToAuthorization(url: URL): void {
    this.authorizationUrl = url
  }

  saveCodeVerifier(verifier: string): void {
    this.store.verifier = verifier
  }

  codeVerifier(): string {
    if (!this.store.verifier) throw new Error('Missing PKCE code verifier.')
    return this.store.verifier
  }

  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): void {
    // A parallel request refreshed the tokens a moment ago: they are good, keep the sign-in.
    if (scope !== 'verifier' && scope !== 'discovery' && Date.now() - this.savedAt < 60_000) return
    if (scope === 'all' || scope === 'client') delete this.store.client
    if (scope === 'all' || scope === 'tokens') delete this.store.tokens
    if (scope === 'all' || scope === 'verifier') delete this.store.verifier
    this.persist()
  }
}
