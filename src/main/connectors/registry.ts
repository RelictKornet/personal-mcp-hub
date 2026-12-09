import { findExecutable } from '../executables'
import { chooseSpec, setupForSpec, type ConnectorSpec, type RegistryServer } from './spec'
import type { CatalogEntry } from '@shared/types'

const REGISTRY_URL = 'https://registry.modelcontextprotocol.io/v0/servers'

// Shown before the user types anything. Bundled so it works without the registry.
export const FEATURED_SERVERS: RegistryServer[] = [
  {
    name: 'com.notion/mcp',
    title: 'Notion',
    description: 'Search, read and edit pages and databases in your Notion workspace.',
    version: '1.0.0',
    remotes: [{ type: 'streamable-http', url: 'https://mcp.notion.com/mcp' }]
  }
]

// Registry servers seen in search results, so the renderer only has to pass ids around.
const seen = new Map<string, RegistryServer>(FEATURED_SERVERS.map((s) => [`registry:${s.name}`, s]))

export function registryServer(catalogId: string): RegistryServer | undefined {
  return seen.get(catalogId)
}

/** "com.notion/mcp" → "notion.com", "io.github.alice/x" → "github.com/alice". */
export function publisherOf(name: string): string {
  const namespace = name.split('/')[0]
  if (namespace.startsWith('io.github.')) return `github.com/${namespace.slice('io.github.'.length)}`
  return namespace.split('.').reverse().join('.')
}

const normalize = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '')

/**
 * A server counts as official when it is hosted on its publisher's own (registry
 * verified) domain and that domain is the app being searched for, e.g.
 * com.notion/mcp served from mcp.notion.com for "notion".
 */
function isOfficial(server: RegistryServer, query: string): boolean {
  const publisher = publisherOf(server.name)
  if (publisher.startsWith('github.com/')) return false
  const label = normalize(publisher.split('.')[0])
  const q = normalize(query)
  const matchesQuery = q.length >= 3 && (label.includes(q) || q.includes(label))
  const hosted = (server.remotes ?? []).some((r) => {
    try {
      const host = new URL(r.url.replace(/\{[^}]+\}/g, 'x')).hostname
      return host === publisher || host.endsWith(`.${publisher}`)
    } catch {
      return false
    }
  })
  return matchesQuery && hosted
}

export function displayName(server: RegistryServer): string {
  if (server.title) return server.title
  const last = server.name.split('/').pop() ?? server.name
  return last.replace(/[-_]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase())
}

export function sourceLabel(spec: ConnectorSpec): string {
  if (spec.type === 'remote') return 'Remote'
  return spec.runtime === 'npx' ? 'npm' : 'PyPI'
}

export async function toCatalogEntry(server: RegistryServer, query: string, official?: boolean): Promise<CatalogEntry> {
  const { spec, reason } = chooseSpec(server)
  let unsupportedReason = reason
  if (spec?.type === 'package' && !(await findExecutable(spec.runtime))) {
    unsupportedReason = spec.runtime === 'npx' ? 'Needs Node.js (npx) installed' : 'Needs uv (uvx) installed'
  }
  return {
    id: `registry:${server.name}`,
    name: displayName(server),
    publisher: publisherOf(server.name),
    description: server.description,
    official: official ?? isOfficial(server, query),
    source: spec ? sourceLabel(spec) : 'Unsupported',
    setup: spec ? setupForSpec(spec) : { auth: 'none', fields: [] },
    unsupportedReason
  }
}

function score(entry: CatalogEntry, query: string): number {
  const q = normalize(query)
  const name = normalize(entry.name)
  let s = 0
  if (entry.official) s += 1000
  if (entry.unsupportedReason) s -= 500
  if (entry.source === 'Remote') s += entry.setup.auth === 'oauth' ? 40 : 30
  else if (!entry.unsupportedReason) s += 10
  if (name === q) s += 50
  else if (name.startsWith(q)) s += 20
  return s
}

async function fetchServers(search: string): Promise<RegistryServer[]> {
  const params = new URLSearchParams({ search, version: 'latest', limit: '100' })
  const res = await fetch(`${REGISTRY_URL}?${params}`, { signal: AbortSignal.timeout(10_000) })
  if (!res.ok) throw new Error(`MCP Registry search failed (${res.status}).`)
  return ((await res.json()) as { servers: { server: RegistryServer }[] }).servers.map((s) => s.server)
}

export async function searchRegistry(query: string): Promise<CatalogEntry[]> {
  // The registry matches server names by substring, so "google tasks" also needs "google-tasks".
  const variants = [...new Set([query, query.replace(/\s+/g, '-'), query.replace(/\s+/g, '')])]
  const servers = new Map<string, RegistryServer>()
  for (const list of await Promise.all(variants.map(fetchServers))) {
    for (const server of list) servers.set(server.name, server)
  }
  const entries = await Promise.all(
    [...servers.values()].map((server) => {
      seen.set(`registry:${server.name}`, server)
      return toCatalogEntry(server, query)
    })
  )
  return entries.sort((a, b) => score(b, query) - score(a, query))
}
