import { googleProvider } from './google'
import type { OAuthProvider } from './types'

// Register new OAuth providers here.
const providers: OAuthProvider[] = [googleProvider]

export function listProviders(): OAuthProvider[] {
  return providers
}

export function getProvider(id: string): OAuthProvider {
  const provider = providers.find((p) => p.id === id)
  if (!provider) throw new Error(`Unknown OAuth provider: ${id}`)
  return provider
}
