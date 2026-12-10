import { appendFile, lstat, mkdir, readdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { shell } from 'electron'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { defineTool, type ApiClient, type ServiceDefinition } from './types'

const MAX_READ_BYTES = 512 * 1024
const MAX_LIST = 500
const MAX_SEARCH_FILES = 2000
const MAX_MATCHES = 100
const SKIP_DIRS = new Set(['.git', 'node_modules', '.Trash', '.DS_Store'])

/** Synced cloud drives (Google Drive, OneDrive, Dropbox…), where shortcuts to shared folders point. */
const CLOUD_STORAGE = join(homedir(), 'Library', 'CloudStorage')
let cloudReal: Promise<string> | null = null

const isUnder = (base: string, p: string): boolean => {
  const rel = relative(base, p)
  return rel === '' || !(rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
}

/**
 * Links inside the folder may lead into a synced cloud drive, e.g. a shared Google Drive folder
 * linked into a course folder. Those are followed; links to anywhere else on the Mac are not.
 */
async function linkAllowed(real: string): Promise<boolean> {
  cloudReal ??= realpath(CLOUD_STORAGE).catch(() => CLOUD_STORAGE)
  return isUnder(await cloudReal, real)
}

/** "~/Documents/x" for display. */
export const displayPath = (path: string): string => {
  const home = homedir()
  return path === home || path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path
}

/** Checks a chosen folder (or, with allowFile, a file) and returns its real path. */
export async function checkFolder(path: string, allowFile = false): Promise<string> {
  const raw = path.trim().replace(/^~(?=$|\/)/, homedir())
  if (!raw || !isAbsolute(raw)) throw new Error(allowFile ? 'Choose a folder or file.' : 'Choose a folder.')
  let real: string
  try {
    real = await realpath(raw)
  } catch {
    throw new Error(`${path} does not exist.`)
  }
  const info = await stat(real)
  if (!info.isDirectory() && !(allowFile && info.isFile())) throw new Error(`${path} is not a folder.`)
  if (real === '/' || real === homedir()) throw new Error('Choose a specific folder, not your whole disk or home folder.')
  return real
}

const rootOf = (api: ApiClient): string => {
  const root = api.folder?.()
  if (!root) throw new Error('This account has no folder.')
  return root
}

/** For an account limited to one file: that file, or null for a folder account. */
async function singleFile(root: string): Promise<string | null> {
  const info = await stat(root).catch(() => null)
  return info?.isFile() ? root : null
}

/** In a one-file account every path must name that file ("" or its name). */
function onlyTheFile(file: string, path: string): string {
  const clean = path.replace(/^\/+/, '').trim()
  if (clean === '' || clean === '.' || clean === basename(file) || clean === file) return file
  throw new Error(`This account is limited to the file ${basename(file)}.`)
}

/**
 * Resolves a path given relative to the account's folder. Paths that leave the folder, also
 * through symlinks, are refused.
 */
async function inside(root: string, path: string, mustExist: boolean): Promise<string> {
  const target = resolve(root, path.replace(/^\/+/, ''))
  const escapes = (p: string) => {
    const rel = relative(root, p)
    return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
  }
  if (escapes(target)) throw new Error('Paths must stay inside the folder.')
  // The deepest part that exists must also be inside after resolving symlinks.
  let existing = target
  for (;;) {
    try {
      const real = await realpath(existing)
      if (escapes(real) && !(await linkAllowed(real))) throw new Error('Paths must stay inside the folder.')
      break
    } catch (error) {
      if ((error as Error).message.startsWith('Paths must')) throw error
      if (mustExist) throw new Error(`Not found: ${path}`)
      const parent = dirname(existing)
      if (parent === existing) break
      existing = parent
    }
  }
  return target
}

const isProbablyText = (buffer: Buffer): boolean => !buffer.subarray(0, 8000).includes(0)

const rel = (root: string, path: string): string => relative(root, path) || '.'

async function walk(root: string, dir: string, recursive: boolean, out: string[], limit: number, seen = new Set<string>()): Promise<void> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (out.length >= limit) return
    if (SKIP_DIRS.has(entry.name)) continue
    const full = join(dir, entry.name)
    out.push(full)
    if (!recursive) continue
    if (entry.isDirectory()) await walk(root, full, recursive, out, limit, seen)
    else if (entry.isSymbolicLink()) {
      // Follow links into cloud drives, each folder once (links can form loops).
      const real = await realpath(full).catch(() => null)
      if (!real || seen.has(real) || !(await linkAllowed(real))) continue
      if (!(await stat(real).catch(() => null))?.isDirectory()) continue
      seen.add(real)
      await walk(root, full, recursive, out, limit, seen)
    }
  }
}

export const folderService: ServiceDefinition = {
  id: 'local-folder',
  name: 'Local Folder',
  publisher: 'This Mac',
  description: 'A folder or file on this Mac: list, read, search, write, move and delete files, e.g. notes, to-do files or documents.',
  auth: { type: 'folder' },
  settings: [
    {
      def: {
        key: 'folder',
        label: 'Folder or file',
        description: 'The folder (and everything in it) or the single file on this Mac Claude may use; nothing else.',
        kind: 'local-path',
        accept: 'both',
        emptyLabel: 'Nothing chosen'
      }
    }
  ],
  tools: [
    defineTool({
      name: 'folder_list',
      title: 'List files',
      description:
        'List files and subfolders in a local folder. Paths are relative to the folder. Links to synced cloud folders (e.g. a shared Google Drive folder) can be opened like subfolders.',
      input: {
        path: z.string().default('').describe('Subfolder, relative to the folder; empty for the folder itself.'),
        recursive: z.boolean().default(false).describe('Include everything in subfolders too.')
      },
      readOnly: true,
      async run({ path, recursive }, api) {
        const root = rootOf(api)
        const file = await singleFile(root)
        if (file) {
          onlyTheFile(file, path)
          const info = await stat(file)
          return { file: displayPath(file), items: [{ path: basename(file), type: 'file', bytes: info.size, modified: info.mtime.toISOString() }] }
        }
        const dir = await inside(root, path, true)
        const found: string[] = []
        await walk(root, dir, recursive, found, MAX_LIST)
        const items = await Promise.all(
          found.map(async (full) => {
            const info = await stat(full).catch(() => null)
            return {
              path: rel(root, full),
              type: info?.isDirectory() ? 'folder' : 'file',
              ...(info?.isFile() ? { bytes: info.size } : {}),
              modified: info?.mtime.toISOString()
            }
          })
        )
        return { folder: displayPath(root), items, ...(found.length >= MAX_LIST ? { truncated: true } : {}) }
      }
    }),
    defineTool({
      name: 'folder_read',
      title: 'Read a file',
      description: 'Read a text file (up to 512 KB) from a local folder.',
      input: { path: z.string().describe('File path relative to the folder.') },
      readOnly: true,
      async run({ path }, api) {
        const root = rootOf(api)
        const only = await singleFile(root)
        const file = only ? onlyTheFile(only, path) : await inside(root, path, true)
        const info = await stat(file)
        if (!info.isFile()) throw new Error(`${path} is not a file.`)
        const buffer = await readFile(file)
        if (!isProbablyText(buffer)) throw new Error(`${path} is not a text file (${info.size} bytes).`)
        const text = buffer.subarray(0, MAX_READ_BYTES).toString('utf8')
        return { path, bytes: info.size, modified: info.mtime.toISOString(), text, ...(info.size > MAX_READ_BYTES ? { truncated: true } : {}) }
      }
    }),
    defineTool({
      name: 'folder_search',
      title: 'Search files',
      description:
        'Find files in a local folder whose name or text contains all the given words (case-insensitive). Files in linked cloud folders (e.g. a shared Google Drive folder) are matched by name only; read them with folder_read.',
      input: {
        query: z.string().min(1).describe('Words to look for.'),
        path: z.string().default('').describe('Subfolder to search in; empty for the whole folder.')
      },
      readOnly: true,
      async run({ query, path }, api) {
        const configured = rootOf(api)
        const only = await singleFile(configured)
        // A one-file account searches just that file.
        const root = only ? dirname(only) : configured
        const words = query.toLowerCase().split(/\s+/).filter(Boolean)
        const found: string[] = []
        if (only) found.push(onlyTheFile(only, path || basename(only)))
        else await walk(root, await inside(root, path, true), true, found, MAX_SEARCH_FILES)
        const matches: { path: string; lines?: string[] }[] = []
        for (const full of found) {
          if (matches.length >= MAX_MATCHES) break
          const name = rel(root, full)
          // Symlinks may point outside the folder, so their contents are not searched. Files reached
          // through a link into a cloud drive are matched by name only: reading would download them.
          const info = await lstat(full).catch(() => null)
          const viaLink = info?.isFile() && !only && !isUnder(root, (await realpath(full).catch(() => full)))
          if (!info?.isFile() || viaLink) {
            if (words.every((w) => name.toLowerCase().includes(w))) matches.push({ path: name })
            continue
          }
          let text = ''
          if (info.size <= MAX_READ_BYTES) {
            const buffer = await readFile(full).catch(() => null)
            if (buffer && isProbablyText(buffer)) text = buffer.toString('utf8')
          }
          const haystack = `${name}\n${text}`.toLowerCase()
          if (!words.every((w) => haystack.includes(w))) continue
          const lines = text
            .split('\n')
            .filter((l) => words.some((w) => l.toLowerCase().includes(w)))
            .slice(0, 5)
            .map((l) => l.trim().slice(0, 200))
          matches.push({ path: name, ...(lines.length ? { lines } : {}) })
        }
        return { matches, ...(matches.length >= MAX_MATCHES ? { truncated: true } : {}) }
      }
    }),
    defineTool({
      name: 'folder_write',
      title: 'Write a file',
      description:
        'Create a text file in a local folder, or append to an existing one. Missing subfolders are created. Never overwrites (that is folder_overwrite_file).',
      input: {
        path: z.string().describe('File path relative to the folder, e.g. "Notes/2026-12-09 Call.md".'),
        content: z.string(),
        mode: z.enum(['create', 'append']).default('create').describe('"create" fails if the file exists.')
      },
      readOnly: false,
      async run({ path, content, mode }, api) {
        const configured = rootOf(api)
        const only = await singleFile(configured)
        const root = only ? dirname(only) : configured
        const file = only ? onlyTheFile(only, path) : await inside(root, path, false)
        if (file === root) throw new Error('Give a file name.')
        if (only && mode === 'create') throw new Error(`${basename(only)} exists. Use mode "append".`)
        if (!only) {
          await mkdir(dirname(file), { recursive: true })
          await inside(root, path, false)
        }
        if (mode === 'append') await appendFile(file, content)
        else await writeFile(file, content, { flag: 'wx' }).catch((error) => {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`${path} already exists. Use mode "append".`)
          throw error
        })
        return { saved: rel(root, file), mode }
      }
    }),
    defineTool({
      name: 'folder_create_folder',
      title: 'Create folder',
      description: 'Create a subfolder (and any missing folders above it) in a local folder.',
      input: { path: z.string().min(1).describe('Folder path relative to the folder, e.g. "Notes/2026".') },
      readOnly: false,
      async run({ path }, api) {
        const root = rootOf(api)
        if (await singleFile(root)) throw new Error('This account is limited to one file; it cannot create folders.')
        const dir = await inside(root, path, false)
        if (dir === root) throw new Error('Give a folder name.')
        await mkdir(dir, { recursive: true })
        await inside(root, path, true)
        return { created: rel(root, dir) }
      }
    }),
    defineTool({
      name: 'folder_move',
      title: 'Move or rename',
      description: 'Move or rename a file or subfolder inside the folder. Never replaces an existing file.',
      input: {
        from: z.string().min(1).describe('Current path relative to the folder.'),
        to: z.string().min(1).describe('New path relative to the folder.')
      },
      readOnly: false,
      async run({ from, to }, api) {
        const root = rootOf(api)
        if (await singleFile(root)) throw new Error('This account is limited to one file; it cannot move it.')
        const source = await inside(root, from, true)
        const target = await inside(root, to, false)
        if (source === root || target === root) throw new Error('The folder itself cannot be moved.')
        if (await lstat(target).catch(() => null)) throw new Error(`${to} already exists.`)
        await mkdir(dirname(target), { recursive: true })
        await rename(source, target)
        return { moved: rel(root, source), to: rel(root, target) }
      }
    }),
    defineTool({
      name: 'folder_overwrite_file',
      title: 'Overwrite a file',
      description: 'Replace the whole content of an existing text file. The old content is lost.',
      input: { path: z.string().describe('File path relative to the folder.'), content: z.string() },
      readOnly: false,
      sensitive: true,
      async run({ path, content }, api) {
        const configured = rootOf(api)
        const only = await singleFile(configured)
        const root = only ? dirname(only) : configured
        const file = only ? onlyTheFile(only, path) : await inside(root, path, true)
        if (!(await stat(file)).isFile()) throw new Error(`${path} is not a file.`)
        await writeFile(file, content)
        return { overwritten: rel(root, file) }
      }
    }),
    defineTool({
      name: 'folder_delete',
      title: 'Move to Trash',
      description: 'Move a file or subfolder to the macOS Trash (it can be put back from there).',
      input: { path: z.string().min(1).describe('Path relative to the folder.') },
      readOnly: false,
      sensitive: true,
      async run({ path }, api) {
        const root = rootOf(api)
        if (await singleFile(root)) throw new Error('This account is limited to one file; it cannot delete it.')
        const target = await inside(root, path, true)
        if (target === root) throw new Error('The folder itself cannot be deleted.')
        await shell.trashItem(target)
        return { trashed: rel(root, target) }
      }
    })
  ]
}
