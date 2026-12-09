export interface OAuthTokens {
  accessToken: string
  refreshToken: string
  expiresAt: number
  scope: string
}

export interface AuthorizationResult {
  tokens: OAuthTokens
  email: string
}

/**
 * An OAuth identity provider. Services declare which provider they use and the
 * scopes they need; adding a non-Google service means adding one of these.
 */
export interface OAuthProvider {
  id: string
  name: string
  /** Where the user creates their own OAuth client. */
  setupUrl: string
  isConfigured(): boolean
  setCredentials(clientId: string, clientSecret: string): void
  authorize(scopes: string[], signal: AbortSignal): Promise<AuthorizationResult>
  refresh(tokens: OAuthTokens): Promise<OAuthTokens>
  revoke(tokens: OAuthTokens): Promise<void>
}
