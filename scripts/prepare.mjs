// Runs after `npm install` and before every build, on any Mac:
// 1. Fetches the Keychain module for both Intel and Apple silicon. npm installs only the one for this
//    Mac, but the app is built universal, so it runs on every Mac.
// 2. Keeps build folders out of iCloud Drive (e.g. a clone in ~/Documents): iCloud tags their files while
//    the app is signed, and codesign refuses tagged files. It also saves uploading node_modules.
// 3. Copies your private additions from the app's data folder into src/main/private/ (ignored by git),
//    so they are built into your copy. Your setup never lives in the repository.
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

function fetchKeyringBinaries() {
  const keyring = join(root, 'node_modules/@napi-rs/keyring/package.json')
  if (!existsSync(keyring)) return
  const optional = JSON.parse(readFileSync(keyring, 'utf8')).optionalDependencies ?? {}
  for (const arch of ['arm64', 'x64']) {
    const name = `@napi-rs/keyring-darwin-${arch}`
    const target = join(root, 'node_modules', name)
    if (existsSync(join(target, 'package.json')) || !optional[name]) continue
    const temp = mkdtempSync(join(tmpdir(), 'hub-keyring-'))
    try {
      const npm = process.env.npm_execpath ? [process.execPath, [process.env.npm_execpath]] : ['npm', []]
      const file = execFileSync(npm[0], [...npm[1], 'pack', `${name}@${optional[name]}`, '--silent', '--pack-destination', temp], {
        cwd: temp,
        encoding: 'utf8'
      })
        .trim()
        .split('\n')
        .pop()
      mkdirSync(target, { recursive: true })
      execFileSync('tar', ['-xzf', join(temp, file), '-C', target, '--strip-components=1'])
      console.log(`Fetched ${name}@${optional[name]} for universal builds.`)
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  }
}

function keepBuildFoldersLocal() {
  for (const name of ['node_modules', 'out', 'dist']) {
    const dir = join(root, name)
    mkdirSync(dir, { recursive: true })
    try {
      execFileSync('xattr', ['-w', 'com.apple.fileprovider.ignore#P', '1', dir])
    } catch {
      // Not supported here (older macOS or another file system): nothing to do.
    }
  }
}

function copyPrivateAdditions() {
  const source = process.env.HUB_PRIVATE_DIR || join(homedir(), 'Library/Application Support/Personal MCP Hub/private')
  if (!existsSync(source)) return
  const target = join(root, 'src/main/private')
  mkdirSync(target, { recursive: true })
  for (const name of readdirSync(source).filter((n) => n.endsWith('.ts'))) {
    const from = join(source, name)
    const to = join(target, name)
    if (existsSync(to) && statSync(to).mtimeMs >= statSync(from).mtimeMs) continue
    copyFileSync(from, to)
    console.log(`Private addition: ${name}`)
  }
}

if (process.platform === 'darwin') {
  fetchKeyringBinaries()
  keepBuildFoldersLocal()
  copyPrivateAdditions()
}
