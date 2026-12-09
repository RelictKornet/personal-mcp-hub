// Saves email attachments, or a whole email as a PDF, into one folder the user picked.
// Every path stays inside that folder and existing files are never overwritten.

import { randomBytes } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { extname, join, relative } from 'node:path'
import { BrowserWindow } from 'electron'
import PostalMime, { type Address, type Attachment, type Email } from 'postal-mime'
import * as db from '../db'
import { messageSourceScript } from './applescript'
import { mailScript } from './osascript'

const FOLDER_SETTING = 'files_folder'
const MAX_SOURCE_BYTES = 200 * 1024 * 1024
// Remote images that don't load in time are left out of the PDF.
const PDF_LOAD_TIMEOUT_MS = 20_000
const MAX_NAME_CHARS = 150

export function filesFolder(): string {
  return db.getSetting(FOLDER_SETTING) ?? join(homedir(), 'Documents', 'Email Files')
}

export function setFilesFolder(path: string): void {
  db.setSetting(FOLDER_SETTING, path)
}

export interface Message {
  mailId: number
  email: Email
}

export async function readMessage(mailId?: number): Promise<Message> {
  const out = await mailScript(messageSourceScript(mailId), MAX_SOURCE_BYTES)
  const newline = out.indexOf('\n')
  const source = out.slice(newline + 1)
  if (newline < 0 || !source.trim()) throw new Error('Mail returned no content for this email.')
  return { mailId: Number(out.slice(0, newline)), email: await PostalMime.parse(source) }
}

const bytes = (a: Attachment): Buffer =>
  typeof a.content === 'string' ? Buffer.from(a.content, 'base64') : Buffer.from(a.content as ArrayBuffer)

/** Images and other parts shown inside the email body, not real attachments. */
const isInline = (a: Attachment): boolean => Boolean(a.related) || (a.disposition !== 'attachment' && Boolean(a.contentId))

const EXTENSIONS: Record<string, string> = {
  'application/pdf': '.pdf',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'text/plain': '.txt',
  'text/calendar': '.ics',
  'application/zip': '.zip',
  'application/xml': '.xml',
  'text/xml': '.xml'
}

function originalName(a: Attachment, index: number): string {
  if (a.filename) return a.filename
  return `attachment-${index}${EXTENSIONS[a.mimeType.toLowerCase()] ?? ''}`
}

/** Strips path separators and control characters, and leading dots so nothing becomes hidden. */
function cleanName(name: string): string {
  return name
    .replace(/[/\\:\u0000-\u001f\u007f]/g, '-')
    .replace(/^[.\s]+/, '')
    .trim()
    .slice(0, MAX_NAME_CHARS)
}

/** A folder below the files folder; ".." and absolute paths can't leave it. */
async function targetDir(folder: string | undefined): Promise<string> {
  const base = filesFolder()
  const parts = (folder ?? '')
    .split(/[/\\]+/)
    .map(cleanName)
    .filter((p) => p && p !== '.' && p !== '..')
  const dir = join(base, ...parts)
  if (relative(base, dir).startsWith('..')) throw new Error('The folder must be inside the files folder.')
  await mkdir(dir, { recursive: true })
  return dir
}

/** Writes without overwriting: "name.pdf", then "name (2).pdf", … */
async function writeUnique(dir: string, name: string, ext: string, data: Buffer): Promise<string> {
  let stem = cleanName(name)
  if (stem.toLowerCase().endsWith(ext.toLowerCase())) stem = stem.slice(0, stem.length - ext.length)
  stem = stem.trim() || 'email'
  for (let n = 1; n < 1000; n++) {
    const path = join(dir, `${stem}${n === 1 ? '' : ` (${n})`}${ext}`)
    try {
      await writeFile(path, data, { flag: 'wx' })
      return path
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  throw new Error(`Too many files named "${stem}${ext}".`)
}

const formatAddress = (a: Address | undefined): string =>
  !a ? '' : 'address' in a && a.address ? (a.name ? `${a.name} <${a.address}>` : a.address) : a.name

const summary = ({ mailId, email }: Message) => ({
  mailId,
  subject: email.subject ?? '',
  from: formatAddress(email.from),
  date: email.date ?? ''
})

export async function listAttachments(mailId?: number) {
  const message = await readMessage(mailId)
  return {
    ...summary(message),
    attachments: message.email.attachments.map((a, i) => ({
      index: i + 1,
      filename: originalName(a, i + 1),
      type: a.mimeType,
      sizeBytes: bytes(a).length,
      ...(isInline(a) ? { inline: true } : {})
    }))
  }
}

export async function saveAttachments(
  mailId: number | undefined,
  folder: string | undefined,
  picks: { index: number; filename?: string }[] | undefined
) {
  const message = await readMessage(mailId)
  const all = message.email.attachments
  const chosen = picks?.length
    ? picks.map((p) => {
        const a = all[p.index - 1]
        if (!a) throw new Error(`This email has no attachment ${p.index}. It has ${all.length}.`)
        return { a, index: p.index, filename: p.filename }
      })
    : all.map((a, i) => ({ a, index: i + 1, filename: undefined as string | undefined })).filter(({ a }) => !isInline(a))
  if (chosen.length === 0) throw new Error('This email has no attachments. Use mail_save_as_pdf to save the email itself.')

  const dir = await targetDir(folder)
  const saved: string[] = []
  for (const { a, index, filename } of chosen) {
    const original = originalName(a, index)
    // The original extension is always kept, so a file can't be disguised as another type.
    const ext = extname(original).slice(0, 12)
    saved.push(await writeUnique(dir, filename || original.slice(0, original.length - ext.length), ext, bytes(a)))
  }
  return { ...summary(message), saved }
}

const escapeHtml = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

/** The email as one HTML page: a header block, then the body with inline images embedded. */
function emailHtml(email: Email): string {
  const date = email.date ? new Date(email.date) : null
  const rows: [string, string][] = [
    ['From', formatAddress(email.from)],
    ['To', (email.to ?? []).map(formatAddress).join(', ')],
    ['Date', date && !isNaN(date.getTime()) ? date.toLocaleString('de-DE', { dateStyle: 'long', timeStyle: 'short' }) : ''],
    ['Subject', email.subject ?? '']
  ]
  const header = `<div style="font:12px/1.5 -apple-system,Helvetica,Arial,sans-serif;color:#222;border-bottom:1px solid #ccc;padding:0 0 10px;margin:0 0 16px">${rows
    .filter(([, v]) => v)
    .map(([k, v]) => `<div><b>${k}:</b> ${escapeHtml(v)}</div>`)
    .join('')}</div>`

  let body = email.html ?? ''
  for (const a of email.attachments) {
    if (!a.contentId) continue
    const cid = a.contentId.replace(/^<|>$/g, '')
    body = body.split(`cid:${cid}`).join(`data:${a.mimeType};base64,${bytes(a).toString('base64')}`)
  }
  if (!body.trim()) {
    body = `<pre style="white-space:pre-wrap;font:13px/1.5 -apple-system,Helvetica,Arial,sans-serif">${escapeHtml(email.text ?? '')}</pre>`
  }

  // Outlook emails use named pages (e.g. "page: WordSection1"), which start a new PDF page after the header.
  const head = '<meta charset="utf-8"><style>@page{margin:14mm}body{margin:0}img{max-width:100%}*{page:auto!important}</style>'
  if (/<body[^>]*>/i.test(body)) {
    const withHeader = body.replace(/<body[^>]*>/i, (tag) => `${tag}${header}`)
    // After the email's own styles, so these win.
    return /<\/head>/i.test(withHeader) ? withHeader.replace(/<\/head>/i, (tag) => `${head}${tag}`) : `${head}${withHeader}`
  }
  return `<!doctype html><html><head>${head}</head><body>${header}${body}</body></html>`
}

/** Renders HTML to an A4 PDF in a hidden window with JavaScript turned off. */
async function renderPdf(html: string): Promise<Buffer> {
  const file = join(tmpdir(), `hub-email-${randomBytes(8).toString('hex')}.html`)
  await writeFile(file, html, { mode: 0o600 })
  const win = new BrowserWindow({
    show: false,
    width: 900,
    height: 1200,
    webPreferences: { javascript: false, sandbox: true, contextIsolation: true, partition: 'email-pdf' }
  })
  try {
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event) => event.preventDefault())
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      win.loadFile(file).catch(() => undefined),
      new Promise<void>((resolve) => (timer = setTimeout(resolve, PDF_LOAD_TIMEOUT_MS)))
    ])
    clearTimeout(timer)
    return await win.webContents.printToPDF({ pageSize: 'A4', printBackground: true })
  } finally {
    win.destroy()
    await rm(file, { force: true })
  }
}

export async function saveAsPdf(mailId: number | undefined, folder: string | undefined, filename: string) {
  const message = await readMessage(mailId)
  const pdf = await renderPdf(emailHtml(message.email))
  const dir = await targetDir(folder)
  return { ...summary(message), saved: await writeUnique(dir, filename || message.email.subject || 'email', '.pdf', pdf) }
}
