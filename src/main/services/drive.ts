import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { z } from 'zod'
import type { SettingOption } from '@shared/types'
import { defineTool, type ApiClient, type ServiceDefinition } from './types'

const API = 'https://www.googleapis.com/drive/v3/files'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files'
const FIELDS = 'id,name,mimeType,modifiedTime,size,webViewLink,parents,owners(emailAddress),driveId,shortcutDetails(targetId,targetMimeType)'
// My Drive and shared drives alike.
const ALL_DRIVES = 'supportsAllDrives=true'
const FOLDER = 'application/vnd.google-apps.folder'
const SHORTCUT = 'application/vnd.google-apps.shortcut'
const MAX_CHARS_DEFAULT = 50_000
const MAX_DOWNLOAD_BYTES = 5 * 1024 * 1024

interface DriveFile {
  id: string
  name: string
  mimeType: string
  modifiedTime?: string
  size?: string
  webViewLink?: string
  parents?: string[]
  owners?: { emailAddress: string }[]
  driveId?: string
  shortcutDetails?: { targetId?: string; targetMimeType?: string }
}

/** Google's own formats and what they are exported to as text. */
const EXPORTS: Record<string, { mime: string; as: string }> = {
  'application/vnd.google-apps.document': { mime: 'text/plain', as: 'text' },
  'application/vnd.google-apps.spreadsheet': { mime: 'text/csv', as: 'csv (first tab)' },
  'application/vnd.google-apps.presentation': { mime: 'text/plain', as: 'text' },
  'application/vnd.google-apps.drawing': { mime: 'image/svg+xml', as: 'svg' }
}

const KINDS: Record<string, string> = {
  [FOLDER]: 'folder',
  'application/vnd.google-apps.document': 'Google Doc',
  'application/vnd.google-apps.spreadsheet': 'Google Sheet',
  'application/vnd.google-apps.presentation': 'Google Slides',
  'application/pdf': 'PDF'
}

const isText = (mime: string): boolean =>
  mime.startsWith('text/') || /json|xml|csv|javascript|yaml|markdown|x-sh|sql/.test(mime)

/**
 * A shortcut (e.g. to a folder someone shared) stands for its target: its id is the target's, so
 * listing or reading it just works.
 */
const summarize = (f: DriveFile) => ({
  ...(f.mimeType === SHORTCUT && f.shortcutDetails?.targetId
    ? {
        id: f.shortcutDetails.targetId,
        name: f.name,
        type: KINDS[f.shortcutDetails.targetMimeType ?? ''] ?? f.shortcutDetails.targetMimeType,
        shortcut: true
      }
    : { id: f.id, name: f.name, type: KINDS[f.mimeType] ?? f.mimeType }),
  modified: f.modifiedTime,
  ...(f.size ? { bytes: Number(f.size) } : {}),
  link: f.webViewLink,
  parentId: f.parents?.[0],
  ...(f.owners?.[0] ? { owner: f.owners[0].emailAddress } : {}),
  ...(f.driveId ? { sharedDriveId: f.driveId } : {})
})

/** Quotes a value for a Drive query. */
export const q = (value: string): string => `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`

async function listFiles(api: ApiClient, query: string, limit: number, orderBy = 'folder,name') {
  const params = new URLSearchParams({
    q: `${query} and trashed = false`,
    fields: `files(${FIELDS}),nextPageToken`,
    pageSize: String(limit),
    includeItemsFromAllDrives: 'true',
    supportsAllDrives: 'true',
    corpora: 'allDrives'
  })
  if (orderBy) params.set('orderBy', orderBy)
  const res = await api.json<{ files: DriveFile[]; nextPageToken?: string }>(`${API}?${params}`)
  return { files: res.files.map(summarize), ...(res.nextPageToken ? { more: true } : {}) }
}

const getFile = (api: ApiClient, fileId: string): Promise<DriveFile> =>
  api.json<DriveFile>(`${API}/${encodeURIComponent(fileId)}?fields=${FIELDS}&${ALL_DRIVES}`)

/** The folder or file the account is limited to, if one is set in the hub. */
const rootOf = (api: ApiClient): string | undefined => api.settings?.folderId || undefined
const rootIsFile = (api: ApiClient): boolean => api.settings?.folderIdKind === 'file'

function noNewFiles(api: ApiClient): void {
  if (rootOf(api) && rootIsFile(api)) {
    throw new Error(`This Drive account is limited to the file "${api.settings?.folderIdName}"; it cannot create files or folders.`)
  }
}

/** Whether a file is the folder or somewhere below it, following parents up. */
async function insideAny(api: ApiClient, id: string, roots: Set<string>, cache: Map<string, string[]>): Promise<boolean> {
  let level = [id]
  for (let depth = 0; depth < 30 && level.length; depth++) {
    if (level.some((l) => roots.has(l))) return true
    const next: string[] = []
    for (const current of level) {
      let parents = cache.get(current)
      if (!parents) {
        const file = await api.json<{ parents?: string[] }>(`${API}/${encodeURIComponent(current)}?fields=parents&${ALL_DRIVES}`).catch(() => ({ parents: [] }))
        parents = file.parents ?? []
        cache.set(current, parents)
      }
      next.push(...parents)
    }
    level = next
  }
  return false
}

/**
 * A check whether files are the folder (or file) the account is limited to, or somewhere below it.
 * Folders linked into it by a shortcut, e.g. a shared folder, count as inside, as they do in Drive.
 */
export function insideCheck(api: ApiClient, root: string): (id: string) => Promise<boolean> {
  const cache = new Map<string, string[]>()
  const roots = new Set([root])
  let linked: Promise<void> | null = null
  // Shortcuts to folders anywhere in the user's Drive; those inside the limit add their targets.
  const addLinkedFolders = async () => {
    const params = new URLSearchParams({
      q: `mimeType = ${q(SHORTCUT)} and trashed = false`,
      fields: 'files(id,parents,shortcutDetails(targetId,targetMimeType))',
      pageSize: '1000',
      includeItemsFromAllDrives: 'true',
      supportsAllDrives: 'true',
      corpora: 'allDrives'
    })
    const res = await api.json<{ files: DriveFile[] }>(`${API}?${params}`).catch(() => ({ files: [] as DriveFile[] }))
    const shortcuts = res.files.filter((s) => s.shortcutDetails?.targetId && s.shortcutDetails.targetMimeType === FOLDER)
    for (const s of shortcuts) cache.set(s.id, s.parents ?? [])
    // Shortcuts inside linked folders count too, so repeat until nothing new is added.
    for (let round = 0; round < 5; round++) {
      let added = false
      for (const s of shortcuts) {
        const target = s.shortcutDetails!.targetId!
        if (!roots.has(target) && (await insideAny(api, s.id, roots, cache))) {
          roots.add(target)
          added = true
        }
      }
      if (!added) break
    }
  }
  return async (id) => {
    if (await insideAny(api, id, roots, cache)) return true
    linked ??= addLinkedFolders()
    await linked
    return roots.size > 1 && insideAny(api, id, roots, cache)
  }
}

export const isInside = (api: ApiClient, id: string, root: string): Promise<boolean> => insideCheck(api, root)(id)

/** Whether files shared with the account stay allowed next to its folder limit (the default). */
const sharedAllowed = (api: ApiClient): boolean => api.settings?.sharedWithMe !== 'off'

/**
 * Whether a file belongs to someone else's sharing: it, or a folder above it, is owned by someone
 * else or lies in a shared drive. Files you made inside a folder someone shared count too.
 */
function sharedCheck(api: ApiClient): (id: string) => Promise<boolean> {
  const cache = new Map<string, { shared: boolean; parents: string[] }>()
  return async (id) => {
    let level = [id]
    for (let depth = 0; depth < 30 && level.length; depth++) {
      const next: string[] = []
      for (const current of level) {
        let node = cache.get(current)
        if (!node) {
          const f = await api
            .json<{ ownedByMe?: boolean; driveId?: string; parents?: string[] }>(
              `${API}/${encodeURIComponent(current)}?fields=ownedByMe,driveId,parents&${ALL_DRIVES}`
            )
            .catch(() => ({ ownedByMe: true, parents: [] as string[] }) as { ownedByMe?: boolean; driveId?: string; parents?: string[] })
          node = { shared: f.ownedByMe === false || !!f.driveId, parents: f.parents ?? [] }
          cache.set(current, node)
        }
        if (node.shared) return true
        next.push(...node.parents)
      }
      level = next
    }
    return false
  }
}

/** Whether the account may use a file: inside its limit, or shared with it if that is allowed. */
function accessCheck(api: ApiClient): (id: string) => Promise<boolean> {
  const root = rootOf(api)
  if (!root) return async () => true
  const inside = insideCheck(api, root)
  const shared = sharedAllowed(api) ? sharedCheck(api) : null
  return async (id) => {
    if (id === MY_DRIVE) return false
    if (id === SHARED_WITH_ME) return !!shared
    return (await inside(id)) || (!!shared && (await shared(id)))
  }
}

async function requireInside(api: ApiClient, id: string): Promise<void> {
  const root = rootOf(api)
  if (root && !(await accessCheck(api)(id))) {
    throw new Error(
      `This Drive account is limited to the ${rootIsFile(api) ? 'file' : 'folder'} "${api.settings?.folderIdName ?? root}"` +
        `${sharedAllowed(api) ? ' and files shared with it' : ''}; that is outside it.`
    )
  }
}

// Virtual places, not real folder ids.
const MY_DRIVE = 'root'
const SHARED_WITH_ME = 'shared_with_me'

const sharedDrives = (api: ApiClient): Promise<{ id: string; name: string }[]> =>
  api
    .json<{ drives?: { id: string; name: string }[] }>('https://www.googleapis.com/drive/v3/drives?pageSize=100')
    .then((r) => r.drives ?? [])
    .catch(() => [])

/**
 * What a picker shows inside a place: folders to open and, when files are accepted, files of the
 * given types. "root" is My Drive, "shared_with_me" what others shared; no parent lists the places.
 */
export async function driveBrowse(
  api: ApiClient,
  parentId: string | undefined,
  accept: 'folder' | 'file' | 'both',
  fileTypes?: string[]
): Promise<SettingOption[]> {
  if (!parentId) {
    const shared = await sharedDrives(api)
    return [
      { id: MY_DRIVE, label: 'My Drive', hasChildren: true, selectable: false, kind: 'folder' },
      { id: SHARED_WITH_ME, label: 'Shared with me', hasChildren: true, selectable: false, kind: 'folder' },
      ...shared.map((d) => ({ id: d.id, label: `${d.name} (shared drive)`, hasChildren: true, kind: 'folder' as const }))
    ]
  }
  const where = parentId === SHARED_WITH_ME ? 'sharedWithMe = true' : `${q(parentId)} in parents`
  const types = accept === 'folder' ? [FOLDER] : fileTypes ? [FOLDER, ...fileTypes] : null
  const typeFilter = types ? ` and (${[...types, SHORTCUT].map((t) => `mimeType = ${q(t)}`).join(' or ')})` : ''
  const params = new URLSearchParams({
    q: `${where}${typeFilter} and trashed = false`,
    fields: 'files(id,name,mimeType,shortcutDetails(targetId,targetMimeType))',
    pageSize: '300',
    orderBy: 'folder,name',
    includeItemsFromAllDrives: 'true',
    supportsAllDrives: 'true',
    corpora: 'allDrives'
  })
  const res = await api.json<{ files: DriveFile[] }>(`${API}?${params}`)
  return res.files.flatMap((f): SettingOption[] => {
    // A shortcut shows as what it points to, e.g. a shared folder linked into this one.
    const target = f.mimeType === SHORTCUT ? f.shortcutDetails : undefined
    if (f.mimeType === SHORTCUT && !target?.targetId) return []
    const id = target?.targetId ?? f.id
    const mime = target?.targetMimeType ?? f.mimeType
    if (mime === FOLDER) return [{ id, label: f.name, hasChildren: true, kind: 'folder', selectable: accept !== 'file' }]
    if (accept === 'folder' || (types && !types.includes(mime))) return []
    return [{ id, label: f.name, kind: 'file' }]
  })
}

/** Looks up one file or folder by id, e.g. from a pasted link. */
export async function driveResolve(api: ApiClient, id: string): Promise<SettingOption> {
  const file = await api.json<DriveFile>(
    `${API}/${encodeURIComponent(id)}?fields=id,name,mimeType,shortcutDetails(targetId,targetMimeType)&${ALL_DRIVES}`
  )
  const target = file.mimeType === SHORTCUT ? file.shortcutDetails : undefined
  const mime = target?.targetMimeType ?? file.mimeType
  return { id: target?.targetId ?? file.id, label: file.name, kind: mime === FOLDER ? 'folder' : 'file' }
}

const fileId = z.string().describe('File id from drive_search or drive_list_folder (also the part after /d/ in a Drive link).')

export const driveService: ServiceDefinition = {
  id: 'google-drive',
  name: 'Google Drive',
  publisher: 'Google',
  description: 'Search, read, organise, copy, share and trash files in Google Drive and shared drives, and create new files and folders.',
  auth: { type: 'oauth', provider: 'google', scopes: ['https://www.googleapis.com/auth/drive'] },
  settings: [
    {
      def: {
        key: 'folderId',
        label: 'Folder or file',
        description: 'Limit Claude to one folder (and everything in it) or one file. Without one, Claude can use the whole Drive.',
        kind: 'drive-item',
        accept: 'both',
        emptyLabel: 'Whole Drive'
      },
      options: (api, parentId) => driveBrowse(api, parentId, 'both'),
      resolve: driveResolve,
      // Described together with "Shared with me" below.
      note: () => null
    },
    {
      def: {
        key: 'sharedWithMe',
        label: 'Shared with me',
        description:
          'With a folder or file chosen above: whether Claude may also use everything others shared with this account (shared folders and shared drives). Without a limit it always can.',
        kind: 'choice',
        emptyLabel: 'Also allowed'
      },
      options: async () => [{ id: 'off', label: 'No shared files' }],
      note: (values) =>
        values.folderId
          ? values.sharedWithMe === 'off'
            ? `only the ${values.folderIdKind === 'file' ? 'file' : 'folder'} "${values.folderIdName || values.folderId}" (id ${values.folderId})`
            : `the ${values.folderIdKind === 'file' ? 'file' : 'folder'} "${values.folderIdName || values.folderId}" (id ${values.folderId}) and everything shared with this account ("shared_with_me")`
          : null
    }
  ],
  tools: [
    defineTool({
      name: 'drive_search',
      title: 'Search files',
      description:
        'Find files by name or by text inside them (Google Docs, PDFs and more), newest first. Covers My Drive and shared drives.',
      input: {
        query: z.string().min(1).describe('Words to look for.'),
        in: z.enum(['name', 'name_and_content']).default('name_and_content'),
        type: z.enum(['any', 'folder', 'document', 'spreadsheet', 'presentation', 'pdf']).default('any'),
        folderId: z.string().optional().describe('Only direct children of this folder.'),
        limit: z.number().int().min(1).max(100).default(25)
      },
      readOnly: true,
      async run(args, api) {
        const words = args.query.trim().split(/\s+/)
        const parts = words.map((w) => (args.in === 'name' ? `name contains ${q(w)}` : `(name contains ${q(w)} or fullText contains ${q(w)})`))
        const mime: Record<string, string> = {
          folder: FOLDER,
          document: 'application/vnd.google-apps.document',
          spreadsheet: 'application/vnd.google-apps.spreadsheet',
          presentation: 'application/vnd.google-apps.presentation',
          pdf: 'application/pdf'
        }
        if (args.type !== 'any') parts.push(`mimeType = ${q(mime[args.type])}`)
        if (args.folderId) {
          await requireInside(api, args.folderId)
          parts.push(`${q(args.folderId)} in parents`)
        }
        // Drive cannot sort full-text searches; newest first otherwise.
        const orderBy = args.in === 'name' ? 'modifiedTime desc' : ''
        const root = rootOf(api)
        if (!root || args.folderId) return listFiles(api, parts.join(' and '), args.limit, orderBy)
        // Limited to a folder: search more widely, keep what lies inside it (or is shared, if allowed).
        const found = await listFiles(api, parts.join(' and '), 100, orderBy)
        const check = accessCheck(api)
        const inside = []
        for (const file of found.files) {
          if (inside.length >= args.limit) break
          if (await check(file.id)) inside.push(file)
        }
        return { files: inside, limitedTo: `${api.settings?.folderIdName ?? root}${sharedAllowed(api) ? ' and files shared with this account' : ''}` }
      }
    }),
    defineTool({
      name: 'drive_list_folder',
      title: 'List folder',
      description:
        'List what is in a folder: folders first, then files by name. Omit folderId for the account\'s folder if one is set in the hub, otherwise an overview of My Drive, files shared with the user and shared drives. Use "root" for My Drive and "shared_with_me" for everything others shared.',
      input: {
        folderId: z.string().optional(),
        limit: z.number().int().min(1).max(200).default(100)
      },
      readOnly: true,
      async run(args, api) {
        const root = rootOf(api)
        if (args.folderId) await requireInside(api, args.folderId)
        const alsoShared = root && sharedAllowed(api) ? { alsoAllowed: 'Files shared with this account: drive_list_folder with folderId "shared_with_me".' } : {}
        if (root && rootIsFile(api) && (!args.folderId || args.folderId === root)) {
          return { files: [summarize(await getFile(api, root))], limitedTo: `file "${api.settings?.folderIdName}"`, ...alsoShared }
        }
        const folder = args.folderId || root
        if (folder === SHARED_WITH_ME) return listFiles(api, 'sharedWithMe = true', args.limit)
        if (folder) return { ...(await listFiles(api, `${q(folder)} in parents`, args.limit)), ...(args.folderId ? {} : alsoShared) }
        // No folder: show where things are, as many people keep little in My Drive itself.
        const [myDrive, sharedWithMe, drives] = await Promise.all([
          listFiles(api, `'root' in parents`, args.limit),
          listFiles(api, 'sharedWithMe = true', args.limit, 'modifiedTime desc'),
          sharedDrives(api)
        ])
        return {
          myDrive: myDrive.files,
          sharedWithMe: sharedWithMe.files,
          sharedDrives: drives,
          ...(myDrive.more || sharedWithMe.more ? { more: 'List a place on its own for more: folderId "root" or "shared_with_me".' } : {})
        }
      }
    }),
    defineTool({
      name: 'drive_read_file',
      title: 'Read file',
      description:
        'Read a file as text: Google Docs and Slides as text, Google Sheets as CSV of the first tab (use the Sheets tools for more), and plain text, CSV, JSON or Markdown files. Other files (PDF, images, Office) return their details and link only. Long files come in parts: pass the returned nextOffset to read on.',
      input: {
        fileId,
        maxChars: z.number().int().min(1000).max(500_000).default(MAX_CHARS_DEFAULT),
        offset: z.number().int().min(0).default(0).describe('Character to start at, for reading a long file in parts.')
      },
      readOnly: true,
      async run(args, api) {
        await requireInside(api, args.fileId)
        const file = await getFile(api, args.fileId)
        const info = summarize(file)
        const id = encodeURIComponent(file.id)
        let text: string
        let format: string
        if (EXPORTS[file.mimeType]) {
          const exp = EXPORTS[file.mimeType]
          text = await api.text(`${API}/${id}/export?mimeType=${encodeURIComponent(exp.mime)}`)
          format = exp.as
        } else if (isText(file.mimeType)) {
          if (Number(file.size ?? 0) > MAX_DOWNLOAD_BYTES * 4) return { ...info, note: 'Too large to read here; open the link.' }
          text = await api.text(`${API}/${id}?alt=media&${ALL_DRIVES}`)
          format = 'text'
        } else {
          return { ...info, note: 'This file type cannot be read as text here; open the link.' }
        }
        return {
          ...info,
          format,
          text: text.slice(args.offset, args.offset + args.maxChars),
          ...(args.offset + args.maxChars < text.length
            ? { truncated: true, totalChars: text.length, nextOffset: args.offset + args.maxChars }
            : args.offset > 0
              ? { totalChars: text.length }
              : {})
        }
      }
    }),
    defineTool({
      name: 'drive_create_file',
      title: 'Create file',
      description:
        'Create a new file from text. As "google_doc" the text becomes a Google Doc; as "text", "markdown" or "csv" a plain file. Never overwrites: Drive allows several files with the same name.',
      input: {
        name: z.string().min(1),
        content: z.string(),
        as: z.enum(['google_doc', 'text', 'markdown', 'csv']).default('google_doc'),
        folderId: z.string().optional().describe('Folder to create it in; the account\'s folder (or My Drive top level) if omitted.')
      },
      readOnly: false,
      async run(args, api) {
        noNewFiles(api)
        const parent = args.folderId || rootOf(api)
        if (args.folderId) await requireInside(api, args.folderId)
        const source = { google_doc: 'text/plain', text: 'text/plain', markdown: 'text/markdown', csv: 'text/csv' }[args.as]
        const metadata = {
          name: args.name,
          ...(args.as === 'google_doc' ? { mimeType: 'application/vnd.google-apps.document' } : {}),
          ...(parent ? { parents: [parent] } : {})
        }
        const boundary = `hub-${randomUUID()}`
        const body =
          `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
          `--${boundary}\r\nContent-Type: ${source}; charset=UTF-8\r\n\r\n${args.content}\r\n--${boundary}--`
        const file = await api.json<DriveFile>(`${UPLOAD}?uploadType=multipart&fields=${FIELDS}&${ALL_DRIVES}`, {
          method: 'POST',
          headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
          body
        })
        return summarize(file)
      }
    }),
    defineTool({
      name: 'drive_create_folder',
      title: 'Create folder',
      description: 'Create a folder, optionally inside another one.',
      input: {
        name: z.string().min(1),
        parentId: z.string().optional().describe('Parent folder; the account\'s folder (or My Drive top level) if omitted.')
      },
      readOnly: false,
      async run(args, api) {
        noNewFiles(api)
        const parent = args.parentId || rootOf(api)
        if (args.parentId) await requireInside(api, args.parentId)
        const file = await api.json<DriveFile>(`${API}?fields=${FIELDS}&${ALL_DRIVES}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: args.name, mimeType: FOLDER, ...(parent ? { parents: [parent] } : {}) })
        })
        return summarize(file)
      }
    }),
    defineTool({
      name: 'drive_move_rename',
      title: 'Move or rename',
      description: 'Rename a file or folder, move it to another folder, or both.',
      input: {
        fileId,
        newName: z.string().min(1).optional(),
        toFolderId: z.string().optional().describe('Folder to move it into.')
      },
      readOnly: false,
      async run(args, api) {
        if (!args.newName && !args.toFolderId) throw new Error('Give newName, toFolderId or both.')
        await requireInside(api, args.fileId)
        if (args.toFolderId) await requireInside(api, args.toFolderId)
        if (rootOf(api) === args.fileId) throw new Error('The account\'s own folder or file cannot be moved or renamed from here.')
        const params = new URLSearchParams({ fields: FIELDS, supportsAllDrives: 'true' })
        if (args.toFolderId) {
          const current = await getFile(api, args.fileId)
          params.set('addParents', args.toFolderId)
          if (current.parents?.length) params.set('removeParents', current.parents.join(','))
        }
        const file = await api.json<DriveFile>(`${API}/${encodeURIComponent(args.fileId)}?${params}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(args.newName ? { name: args.newName } : {})
        })
        return summarize(file)
      }
    }),
    defineTool({
      name: 'drive_copy',
      title: 'Copy file',
      description: 'Make a copy of a file, optionally with a new name or in another folder.',
      input: {
        fileId,
        newName: z.string().min(1).optional(),
        toFolderId: z.string().optional().describe('Folder for the copy; next to the original if omitted.')
      },
      readOnly: false,
      async run(args, api) {
        noNewFiles(api)
        await requireInside(api, args.fileId)
        if (args.toFolderId) await requireInside(api, args.toFolderId)
        const file = await api.json<DriveFile>(`${API}/${encodeURIComponent(args.fileId)}/copy?fields=${FIELDS}&${ALL_DRIVES}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...(args.newName ? { name: args.newName } : {}), ...(args.toFolderId ? { parents: [args.toFolderId] } : {}) })
        })
        return summarize(file)
      }
    }),
    defineTool({
      name: 'drive_restore_from_trash',
      title: 'Restore from trash',
      description: 'Take a file or folder back out of the trash.',
      input: { fileId },
      readOnly: false,
      async run(args, api) {
        await requireInside(api, args.fileId)
        const file = await api.json<DriveFile>(`${API}/${encodeURIComponent(args.fileId)}?fields=${FIELDS}&${ALL_DRIVES}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ trashed: false })
        })
        return summarize(file)
      }
    }),
    defineTool({
      name: 'drive_list_permissions',
      title: 'Who has access',
      description: 'List who can open a file or folder and with which role.',
      input: { fileId },
      readOnly: true,
      async run(args, api) {
        await requireInside(api, args.fileId)
        return api.json(
          `${API}/${encodeURIComponent(args.fileId)}/permissions?fields=permissions(id,type,role,emailAddress,domain,displayName,deleted)&${ALL_DRIVES}`
        )
      }
    }),
    defineTool({
      name: 'drive_update_file',
      title: 'Replace file content',
      description:
        'Replace the whole content of a text file or Google Doc with new text. The old content stays only in the version history.',
      input: { fileId, content: z.string() },
      readOnly: false,
      sensitive: true,
      async run(args, api) {
        await requireInside(api, args.fileId)
        const current = await getFile(api, args.fileId)
        const isDoc = current.mimeType === 'application/vnd.google-apps.document'
        if (!isDoc && !isText(current.mimeType)) throw new Error(`Only text files and Google Docs can be replaced with text; this is ${current.mimeType}.`)
        const file = await api.json<DriveFile>(`${UPLOAD}/${encodeURIComponent(args.fileId)}?uploadType=media&fields=${FIELDS}&${ALL_DRIVES}`, {
          method: 'PATCH',
          headers: { 'Content-Type': `${isDoc ? 'text/plain' : current.mimeType}; charset=UTF-8` },
          body: args.content
        })
        return summarize(file)
      }
    }),
    defineTool({
      name: 'drive_trash',
      title: 'Move to trash',
      description: 'Move a file or folder to the Drive trash. Drive deletes it for good after 30 days.',
      input: { fileId },
      readOnly: false,
      sensitive: true,
      async run(args, api) {
        await requireInside(api, args.fileId)
        if (rootOf(api) === args.fileId) throw new Error('The account\'s own folder or file cannot be trashed from here.')
        const file = await api.json<DriveFile>(`${API}/${encodeURIComponent(args.fileId)}?fields=${FIELDS}&${ALL_DRIVES}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ trashed: true })
        })
        return { trashed: summarize(file) }
      }
    }),
    defineTool({
      name: 'drive_share',
      title: 'Share',
      description: 'Give a person, a whole domain or anyone with the link access to a file or folder.',
      input: {
        fileId,
        with: z.enum(['user', 'domain', 'anyone']).default('user'),
        email: z.string().optional().describe('For "user": the person\'s email.'),
        domain: z.string().optional().describe('For "domain": e.g. example.com.'),
        role: z.enum(['reader', 'commenter', 'writer']).default('reader'),
        notify: z.boolean().default(true).describe('For "user": send them an email.')
      },
      readOnly: false,
      sensitive: true,
      async run(args, api) {
        await requireInside(api, args.fileId)
        if (args.with === 'user' && !args.email) throw new Error('Give the email of the person to share with.')
        if (args.with === 'domain' && !args.domain) throw new Error('Give the domain to share with.')
        const body = {
          type: args.with,
          role: args.role,
          ...(args.with === 'user' ? { emailAddress: args.email } : {}),
          ...(args.with === 'domain' ? { domain: args.domain } : {})
        }
        const notify = args.with === 'user' ? `sendNotificationEmail=${args.notify}&` : ''
        return api.json(`${API}/${encodeURIComponent(args.fileId)}/permissions?${notify}${ALL_DRIVES}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        })
      }
    }),
    defineTool({
      name: 'drive_unshare',
      title: 'Remove access',
      description: 'Remove someone\'s access to a file or folder; permissionId comes from drive_list_permissions.',
      input: { fileId, permissionId: z.string() },
      readOnly: false,
      sensitive: true,
      async run(args, api) {
        await requireInside(api, args.fileId)
        await api.text(`${API}/${encodeURIComponent(args.fileId)}/permissions/${encodeURIComponent(args.permissionId)}?${ALL_DRIVES}`, { method: 'DELETE' })
        return { removed: args.permissionId }
      }
    }),
    defineTool({
      name: 'drive_upload_local_file',
      title: 'Upload a file from this Mac',
      description: 'Upload a file from this Mac (absolute path, up to 50 MB) to Drive, unchanged.',
      input: {
        path: z.string().describe('Absolute path on this Mac, e.g. /Users/me/Documents/report.pdf.'),
        name: z.string().optional().describe('Name in Drive; the file name if omitted.'),
        folderId: z.string().optional().describe('Folder to upload into; the account\'s folder (or My Drive top level) if omitted.')
      },
      readOnly: false,
      sensitive: true,
      async run(args, api) {
        noNewFiles(api)
        const parent = args.folderId || rootOf(api)
        if (args.folderId) await requireInside(api, args.folderId)
        const info = await stat(args.path).catch(() => null)
        if (!info?.isFile()) throw new Error(`${args.path} is not a file.`)
        if (info.size > 50 * 1024 * 1024) throw new Error('The file is larger than 50 MB.')
        const metadata = { name: args.name || basename(args.path), ...(parent ? { parents: [parent] } : {}) }
        const boundary = `hub-${randomUUID()}`
        const body = Buffer.concat([
          Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`),
          await readFile(args.path),
          Buffer.from(`\r\n--${boundary}--`)
        ])
        const file = await api.json<DriveFile>(`${UPLOAD}?uploadType=multipart&fields=${FIELDS}&${ALL_DRIVES}`, {
          method: 'POST',
          headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
          body
        })
        return summarize(file)
      }
    })
  ]
}
