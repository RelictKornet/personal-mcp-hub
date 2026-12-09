import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import { constants } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

// Apps launched from Finder get a minimal PATH, so look in the usual install locations first.
const SEARCH_DIRS = [
  join(homedir(), '.local/bin'),
  join(homedir(), '.local/node/bin'),
  join(homedir(), '.claude/local'),
  '/opt/homebrew/bin',
  '/usr/local/bin'
]

const found = new Map<string, string | null>()
let shellPath: string | undefined

/** The PATH of the user's login shell, falling back to the system default. */
export async function loginShellPath(): Promise<string> {
  if (shellPath === undefined) {
    try {
      const { stdout } = await run('/bin/zsh', ['-lc', 'printf %s "$PATH"'], { timeout: 5000 })
      shellPath = stdout.trim() || '/usr/bin:/bin:/usr/sbin:/sbin'
    } catch {
      shellPath = '/usr/bin:/bin:/usr/sbin:/sbin'
    }
  }
  return shellPath
}

export async function findExecutable(name: string): Promise<string | null> {
  if (found.has(name)) return found.get(name)!
  const dirs = [...SEARCH_DIRS, ...(await loginShellPath()).split(':')]
  for (const dir of dirs) {
    const candidate = join(dir, name)
    try {
      await access(candidate, constants.X_OK)
      found.set(name, candidate)
      return candidate
    } catch {
      // Try the next one.
    }
  }
  found.set(name, null)
  return null
}
