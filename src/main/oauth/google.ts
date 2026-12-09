import { createHash, randomBytes } from 'node:crypto'
import { shell } from 'electron'
import { getJsonSecret, setJsonSecret } from '../keychain'
import { startLoopback } from './loopback'
import { extensions } from '../extensions'
import { SignInExpiredError, type AuthorizationResult, type OAuthProvider, type OAuthTokens } from './types'

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke'
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo'
const IDENTITY_SCOPES = ['openid', 'email']
const CLIENT_KEY = 'oauth-client:google'

interface ClientCredentials {
  clientId: string
  clientSecret: string
}

interface TokenResponse {
  access_token: string
  expires_in: number
  refresh_token?: string
  scope: string
  error?: string
  error_description?: string
}

const base64url = (buf: Buffer): string => buf.toString('base64url')

/** A client built into this copy of the app (src/main/private/), if any. */
const builtInClient = (): ClientCredentials | null => extensions.find((e) => e.googleClient)?.googleClient ?? null

/**
 * The OAuth client to use: the one that issued an account's tokens when given, otherwise your own
 * (set in the app) or the built-in one.
 */
function credentials(clientId?: string): ClientCredentials {
  const own = getJsonSecret<ClientCredentials>(CLIENT_KEY)
  const builtIn = builtInClient()
  if (clientId) {
    if (own?.clientId === clientId) return own
    if (builtIn?.clientId === clientId) return builtIn
  }
  const creds = own ?? builtIn
  if (!creds) throw new Error('Google OAuth client is not configured.')
  return creds
}

// Google's answers that mean the sign-in itself is gone; anything else (offline, server trouble) passes.
const PERMANENT = new Set(['invalid_grant', 'invalid_client', 'unauthorized_client', 'invalid_scope'])

async function tokenRequest(params: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params)
  })
  const body = (await res.json().catch(() => ({}))) as TokenResponse
  if (!res.ok || body.error) {
    const message = `Google token request failed: ${body.error_description ?? body.error ?? res.status}`
    throw body.error && PERMANENT.has(body.error) ? new SignInExpiredError(message) : new Error(message)
  }
  return body
}

export const googleProvider: OAuthProvider = {
  id: 'google',
  name: 'Google',
  setupUrl: 'https://console.cloud.google.com/apis/credentials',

  isConfigured() {
    return getJsonSecret<ClientCredentials>(CLIENT_KEY) !== null || builtInClient() !== null
  },

  setCredentials(clientId, clientSecret) {
    setJsonSecret(CLIENT_KEY, { clientId: clientId.trim(), clientSecret: clientSecret.trim() })
  },

  async authorize(scopes, signal): Promise<AuthorizationResult> {
    const { clientId, clientSecret } = credentials()
    const verifier = base64url(randomBytes(32))
    const challenge = base64url(createHash('sha256').update(verifier).digest())
    const state = base64url(randomBytes(16))
    const loopback = await startLoopback(signal)

    try {
      const url = new URL(AUTH_URL)
      url.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: loopback.redirectUri,
        response_type: 'code',
        scope: [...IDENTITY_SCOPES, ...scopes].join(' '),
        access_type: 'offline',
        // Always ask for consent so Google returns a refresh token, and let the
        // user pick an account so several accounts can be connected.
        prompt: 'consent select_account',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state
      }).toString()
      await shell.openExternal(url.toString())

      const params = await loopback.waitForCallback()
      if (params.get('error')) throw new Error(`Google sign-in failed: ${params.get('error')}`)
      if (params.get('state') !== state) throw new Error('Google sign-in failed: state mismatch.')

      const token = await tokenRequest({
        code: params.get('code') ?? '',
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: loopback.redirectUri,
        grant_type: 'authorization_code',
        code_verifier: verifier
      })
      if (!token.refresh_token) throw new Error('Google did not return a refresh token.')

      const granted = new Set(token.scope.split(' '))
      const missing = scopes.filter((s) => !granted.has(s))
      if (missing.length > 0) {
        throw new Error('Not all permissions were granted. Please tick every checkbox on the Google consent screen.')
      }

      const userinfo = await fetch(USERINFO_URL, { headers: { Authorization: `Bearer ${token.access_token}` } })
      const { email } = (await userinfo.json()) as { email?: string }

      return {
        email: email ?? 'unknown',
        tokens: {
          accessToken: token.access_token,
          refreshToken: token.refresh_token,
          expiresAt: Date.now() + token.expires_in * 1000,
          scope: token.scope,
          clientId
        }
      }
    } finally {
      loopback.close()
    }
  },

  async refresh(tokens): Promise<OAuthTokens> {
    const { clientId, clientSecret } = credentials(tokens.clientId)
    const token = await tokenRequest({
      refresh_token: tokens.refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'refresh_token'
    })
    return {
      accessToken: token.access_token,
      refreshToken: token.refresh_token ?? tokens.refreshToken,
      expiresAt: Date.now() + token.expires_in * 1000,
      scope: token.scope ?? tokens.scope,
      clientId
    }
  },

  async revoke(tokens) {
    await fetch(REVOKE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: tokens.refreshToken })
    }).catch(() => undefined)
  }
}
