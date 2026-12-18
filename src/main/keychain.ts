import { Entry, findCredentials } from '@napi-rs/keyring'

// All secrets live in the macOS Keychain under this service name.
const SERVICE = 'Personal MCP Hub'

// Secrets read or written in this run. A Keychain that is briefly locked or busy (after sleep, right
// after login) then never makes a connected account look signed out.
const cache = new Map<string, string | null>()

function readKeychain(key: string): string | null {
  let lastError: unknown
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return new Entry(SERVICE, key).getPassword() ?? null
    } catch (error) {
      lastError = error
      // Short synchronous pause before trying again; reads are rare thanks to the cache.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300)
    }
  }
  throw lastError
}

export function getSecret(key: string): string | null {
  const known = cache.get(key)
  if (known) return known
  try {
    const value = readKeychain(key)
    cache.set(key, value)
    return value
  } catch (error) {
    // Unreadable right now: what this run already knew is still good.
    if (known !== undefined) return known
    throw new Error(`The Keychain could not be read right now (${(error as Error).message}). Try again in a moment.`)
  }
}

export function setSecret(key: string, value: string): void {
  cache.set(key, value)
  new Entry(SERVICE, key).setPassword(value)
}

export function deleteSecret(key: string): void {
  cache.delete(key)
  try {
    new Entry(SERVICE, key).deletePassword()
  } catch {
    // Already gone.
  }
}

export function getJsonSecret<T>(key: string): T | null {
  const raw = getSecret(key)
  return raw ? (JSON.parse(raw) as T) : null
}

export function setJsonSecret(key: string, value: unknown): void {
  setSecret(key, JSON.stringify(value))
}

/** Every secret of the hub, for moving the setup to another Mac. */
export function listSecrets(): { key: string; value: string }[] {
  return findCredentials(SERVICE).map((c) => ({ key: c.account, value: c.password }))
}
