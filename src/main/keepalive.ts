import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { app } from 'electron'

const run = promisify(execFile)

const LABEL = 'com.personal-mcp-hub.keepalive'
const PLIST = join(homedir(), 'Library/LaunchAgents', `${LABEL}.plist`)

const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const sh = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`

/**
 * Checks once a minute, from login on, that the hub answers on its port. If it does not, it starts
 * the hub; if the hub runs but has stopped answering for three checks in a row, it restarts it.
 * Claude's MCP connection therefore comes back by itself after a crash, a hang or a quit.
 */
function script(appPath: string, port: number, stateFile: string): string {
  // The brackets keep pgrep and pkill from matching this script's own command line, which contains the path.
  const exe = `${appPath}/Contents/MacOS/`.replace(/^\/(.)/, '/[$1]')
  return [
    `code=$(/usr/bin/curl -s -m 10 -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:${port}/mcp)`,
    `case "$code" in 2??|4??) echo 0 > ${sh(stateFile)}; exit 0;; esac`,
    `if /usr/bin/pgrep -f ${sh(exe)} >/dev/null; then`,
    `  n=$(( $(cat ${sh(stateFile)} 2>/dev/null || echo 0) + 1 )); echo $n > ${sh(stateFile)}`,
    `  [ "$n" -lt 3 ] && exit 0`,
    `  /usr/bin/pkill -9 -f ${sh(exe)}; sleep 2`,
    `fi`,
    `echo 0 > ${sh(stateFile)}`,
    `/usr/bin/open -g ${sh(appPath)}`
  ].join('\n')
}

function plist(command: string, logFile: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${LABEL}</string>
	<key>ProgramArguments</key>
	<array>
		<string>/bin/sh</string>
		<string>-c</string>
		<string>${xml(command)}</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>StartInterval</key>
	<integer>60</integer>
	<key>ProcessType</key>
	<string>Background</string>
	<key>StandardErrorPath</key>
	<string>${xml(logFile)}</string>
</dict>
</plist>
`
}

/** Installs or updates the watchdog; only for the installed app, not in development. */
export async function installKeepAlive(port: number): Promise<void> {
  if (!app.isPackaged) return
  const appPath = app.getPath('exe').replace(/\/Contents\/MacOS\/[^/]+$/, '')
  if (!appPath.endsWith('.app')) return
  const dataDir = app.getPath('userData')
  const content = plist(script(appPath, port, join(dataDir, 'keepalive-state')), join(dataDir, 'keepalive.log'))
  const current = await readFile(PLIST, 'utf8').catch(() => '')
  const domain = `gui/${userInfo().uid}`
  const loaded = await run('/bin/launchctl', ['print', `${domain}/${LABEL}`]).then(
    () => true,
    () => false
  )
  if (current === content && loaded) return
  await mkdir(join(homedir(), 'Library/LaunchAgents'), { recursive: true })
  await writeFile(PLIST, content)
  if (loaded) await run('/bin/launchctl', ['bootout', `${domain}/${LABEL}`]).catch(() => undefined)
  await run('/bin/launchctl', ['bootstrap', domain, PLIST])
}
