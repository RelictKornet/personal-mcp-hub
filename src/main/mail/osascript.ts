import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** Runs an AppleScript that talks to Mail, with a readable error when the hub may not control Mail. */
export async function mailScript(script: string, maxBuffer = 10 * 1024 * 1024, timeout = 60_000): Promise<string> {
  try {
    const { stdout } = await run('/usr/bin/osascript', ['-e', script], { timeout, maxBuffer })
    return stdout
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? ''
    if (stderr.includes('-1743')) {
      throw new Error('Allow Personal MCP Hub to control Mail in System Settings → Privacy & Security → Automation.')
    }
    // "execution error: <message> (-2700)" → "<message>"
    const message = stderr.match(/execution error: (.*?)(?: \(-?\d+\))?\s*$/s)?.[1]
    throw new Error(message?.trim() || stderr.trim() || (error as Error).message)
  }
}
