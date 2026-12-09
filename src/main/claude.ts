import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { findExecutable } from './executables'

const run = promisify(execFile)

export const SERVER_NAME = 'personal-mcp-hub'

export function findClaudeCli(): Promise<string | null> {
  return findExecutable('claude')
}

function addArgs(url: string, token: string): string[] {
  return ['mcp', 'add', '--transport', 'http', '--scope', 'user', SERVER_NAME, url, '--header', `Authorization: Bearer ${token}`]
}

export function setupCommand(url: string, token: string): string {
  return ['claude', ...addArgs(url, token).map((a) => (/\s/.test(a) ? `"${a}"` : a))].join(' ')
}

interface Registration {
  registered: boolean
  outdated: boolean
}

/** Reads the user-scope MCP config Claude Code keeps in ~/.claude.json. */
export async function readRegistration(url: string, token: string): Promise<Registration> {
  try {
    const config = JSON.parse(await readFile(join(homedir(), '.claude.json'), 'utf8')) as {
      mcpServers?: Record<string, { url?: string; headers?: Record<string, string> }>
    }
    const entry = config.mcpServers?.[SERVER_NAME]
    if (!entry) return { registered: false, outdated: false }
    return { registered: true, outdated: entry.url !== url || entry.headers?.Authorization !== `Bearer ${token}` }
  } catch {
    return { registered: false, outdated: false }
  }
}

export async function registerWithClaude(url: string, token: string): Promise<void> {
  const cli = await findClaudeCli()
  if (!cli) throw new Error('Claude Code CLI not found. Run the setup command in a terminal instead.')
  if ((await readRegistration(url, token)).registered) {
    await run(cli, ['mcp', 'remove', '--scope', 'user', SERVER_NAME], { timeout: 30_000 })
  }
  try {
    await run(cli, addArgs(url, token), { timeout: 30_000 })
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim()
    throw new Error(stderr || (error as Error).message)
  }
}
