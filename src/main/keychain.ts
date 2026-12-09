import { Entry } from '@napi-rs/keyring'

// All secrets live in the macOS Keychain under this service name.
const SERVICE = 'Personal MCP Hub'

export function getSecret(key: string): string | null {
  return new Entry(SERVICE, key).getPassword() ?? null
}

export function setSecret(key: string, value: string): void {
  new Entry(SERVICE, key).setPassword(value)
}

export function deleteSecret(key: string): void {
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
