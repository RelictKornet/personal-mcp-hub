import type { SetupField, SetupInfo } from '@shared/types'

// Shapes from the MCP Registry server.json schema (only the parts the hub uses).

export interface RegistryInput {
  name?: string
  description?: string
  isRequired?: boolean
  isSecret?: boolean
  value?: string
  default?: string
  valueHint?: string
  type?: 'positional' | 'named'
  variables?: Record<string, RegistryInput>
}

export interface RegistryRemote {
  type: string
  url: string
  headers?: RegistryInput[]
  variables?: Record<string, RegistryInput>
}

export interface RegistryPackage {
  registryType: string
  identifier: string
  version?: string
  transport: { type: string }
  environmentVariables?: RegistryInput[]
  packageArguments?: RegistryInput[]
  runtimeArguments?: RegistryInput[]
}

export interface RegistryServer {
  name: string
  title?: string
  description: string
  version: string
  websiteUrl?: string
  remotes?: RegistryRemote[]
  packages?: RegistryPackage[]
}

/** How the hub reaches a connector: a remote MCP endpoint or a local package run over stdio. */
export type ConnectorSpec =
  | {
      type: 'remote'
      transport: 'streamable-http' | 'sse'
      url: string
      urlVariables: Record<string, RegistryInput>
      headers: RegistryInput[]
    }
  | {
      type: 'package'
      runtime: 'npx' | 'uvx'
      identifier: string
      version?: string
      env: RegistryInput[]
      args: RegistryInput[]
      runtimeArgs: RegistryInput[]
    }

const PLACEHOLDER = /\{([^}]+)\}/g

const humanize = (key: string): string =>
  key.replace(/[_-]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase())

/** Picks the best way to run a server: remote endpoints first, then npm, then PyPI. */
export function chooseSpec(server: RegistryServer): { spec?: ConnectorSpec; reason?: string } {
  const remotes = server.remotes ?? []
  const remote = remotes.find((r) => r.type === 'streamable-http') ?? remotes.find((r) => r.type === 'sse')
  if (remote) {
    return {
      spec: {
        type: 'remote',
        transport: remote.type as 'streamable-http' | 'sse',
        url: remote.url,
        urlVariables: remote.variables ?? {},
        headers: remote.headers ?? []
      }
    }
  }
  const packages = (server.packages ?? []).filter((p) => p.transport.type === 'stdio')
  const pkg = packages.find((p) => p.registryType === 'npm') ?? packages.find((p) => p.registryType === 'pypi')
  if (pkg) {
    return {
      spec: {
        type: 'package',
        runtime: pkg.registryType === 'npm' ? 'npx' : 'uvx',
        identifier: pkg.identifier,
        version: pkg.version,
        env: pkg.environmentVariables ?? [],
        args: pkg.packageArguments ?? [],
        runtimeArgs: pkg.runtimeArguments ?? []
      }
    }
  }
  const kinds = (server.packages ?? []).map((p) => p.registryType)
  if (kinds.includes('oci')) return { reason: 'Only available as a Docker image' }
  if (kinds.includes('mcpb')) return { reason: 'Only available as an MCP bundle' }
  return { reason: 'No supported way to run this server' }
}

function fieldsFromInput(input: RegistryInput, fallbackKey: string, includeOptional: boolean): SetupField[] {
  if (input.value !== undefined) {
    // A fixed value, possibly with {placeholders} the user fills in.
    return [...input.value.matchAll(PLACEHOLDER)].map(([, name]) => {
      const variable = input.variables?.[name]
      return {
        key: name,
        label: humanize(name),
        description: variable?.description ?? input.description,
        secret: variable?.isSecret ?? input.isSecret ?? false,
        required: variable?.isRequired ?? true,
        defaultValue: variable?.default
      }
    })
  }
  if (!input.isRequired && !includeOptional) return []
  return [
    {
      key: fallbackKey,
      label: input.name ?? humanize(fallbackKey),
      description: input.description,
      secret: input.isSecret ?? false,
      required: input.isRequired ?? false,
      defaultValue: input.default
    }
  ]
}

const argKey = (arg: RegistryInput, index: number): string => arg.name ?? arg.valueHint ?? `argument_${index + 1}`

export function fieldsForSpec(spec: ConnectorSpec): SetupField[] {
  const fields =
    spec.type === 'remote'
      ? [
          ...fieldsFromInput({ value: spec.url, variables: spec.urlVariables }, 'url', false),
          ...spec.headers.flatMap((h) => fieldsFromInput(h, h.name ?? 'header', true))
        ]
      : [
          ...spec.env.flatMap((e) => fieldsFromInput(e, e.name ?? 'env', true)),
          ...[...spec.runtimeArgs, ...spec.args].flatMap((a, i) => fieldsFromInput(a, argKey(a, i), false))
        ]
  const seen = new Set<string>()
  return fields.filter((f) => !seen.has(f.key) && seen.add(f.key))
}

export function setupForSpec(spec: ConnectorSpec): SetupInfo {
  const fields = fieldsForSpec(spec)
  if (spec.type === 'remote') {
    const needsKey = fields.some((f) => f.required)
    return {
      auth: needsKey ? 'fields' : 'oauth',
      fields,
      note: needsKey ? undefined : 'Your browser opens to sign in if the server asks for it.'
    }
  }
  return {
    auth: fields.length > 0 ? 'fields' : 'none',
    fields,
    note: `Runs locally with ${spec.runtime}. The first start downloads ${spec.identifier}.`
  }
}

const fill = (template: string, variables: Record<string, RegistryInput> | undefined, values: Record<string, string>): string =>
  template.replace(PLACEHOLDER, (_, name: string) => values[name] || variables?.[name]?.default || '')

function resolveInput(input: RegistryInput, key: string, values: Record<string, string>): string | undefined {
  if (input.value !== undefined) return fill(input.value, input.variables, values)
  return values[key]?.trim() || input.default || undefined
}

export function resolveUrl(spec: Extract<ConnectorSpec, { type: 'remote' }>, values: Record<string, string>): string {
  return fill(spec.url, spec.urlVariables, values)
}

export function resolveHeaders(spec: Extract<ConnectorSpec, { type: 'remote' }>, values: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const h of spec.headers) {
    const value = h.name ? resolveInput(h, h.name, values) : undefined
    if (h.name && value) headers[h.name] = value
  }
  return headers
}

export function resolveEnv(spec: Extract<ConnectorSpec, { type: 'package' }>, values: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const e of spec.env) {
    const value = e.name ? resolveInput(e, e.name, values) : undefined
    if (e.name && value) env[e.name] = value
  }
  return env
}

export function resolveArgs(inputs: RegistryInput[], values: Record<string, string>, offset = 0): string[] {
  return inputs.flatMap((arg, i) => {
    const value = resolveInput(arg, argKey(arg, i + offset), values)
    if (arg.type === 'named') return value ? [arg.name!, value] : arg.isRequired ? [arg.name!] : []
    return value ? [value] : []
  })
}
