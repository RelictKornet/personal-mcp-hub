// Unsubscribes from mailing lists through the List-Unsubscribe header only (RFC 2369 / RFC 8058):
// a one-click HTTPS POST, or an unsubscribe email sent through Apple Mail. Links in the email body
// are never opened, and no web page is ever loaded.

import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { readMessage } from './files'
import { mailScript } from './osascript'

const REQUEST_TIMEOUT_MS = 20_000

const quote = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

function header(headers: { key: string; value: string }[], name: string): string {
  return headers.find((h) => h.key === name)?.value ?? ''
}

/** "<https://a>, <mailto:b>" → ["https://a", "mailto:b"] */
function listUris(value: string): string[] {
  return [...value.matchAll(/<([^>]+)>/g)].map((m) => m[1].replace(/\s+/g, ''))
}

/** Blocks loopback, private, link-local and similar addresses, so an email can't make the hub call local services. */
function isPublicAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number)
    return !(
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    )
  }
  const v6 = ip.toLowerCase()
  if (v6.startsWith('::ffff:')) return isPublicAddress(v6.slice(7))
  return !(v6 === '::' || v6 === '::1' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe8') || v6.startsWith('fe9') || v6.startsWith('fea') || v6.startsWith('feb'))
}

async function oneClick(url: URL): Promise<string> {
  if (url.protocol !== 'https:') throw new Error('One-click unsubscribe links must use https.')
  const addresses = await lookup(url.hostname, { all: true })
  if (addresses.length === 0 || !addresses.every((a) => isPublicAddress(a.address))) {
    throw new Error(`Refusing to contact ${url.hostname}: it is not a public internet address.`)
  }
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'List-Unsubscribe=One-Click',
    // RFC 8058: a redirect counts as handled; following it would turn the POST into a GET.
    redirect: 'manual',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  })
  if (res.status >= 400) throw new Error(`The sender's server answered HTTP ${res.status}.`)
  return `one-click request to ${url.hostname} (HTTP ${res.status})`
}

/** The Mail account address the newsletter was sent to, so the unsubscribe email comes from it. */
async function receivingAddress(recipients: string): Promise<string | undefined> {
  const out = await mailScript(`tell application "Mail"
	set out to ""
	repeat with acc in every account
		repeat with addr in (email addresses of acc)
			set out to out & addr & linefeed
		end repeat
	end repeat
	return out
end tell`).catch(() => '')
  const haystack = recipients.toLowerCase()
  return out
    .split('\n')
    .map((a) => a.trim())
    .find((a) => a && haystack.includes(a.toLowerCase()))
}

async function unsubscribeByEmail(uri: string, recipients: string): Promise<string> {
  const [target, query = ''] = uri.slice('mailto:'.length).split('?')
  const to = decodeURIComponent(target)
  if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(to)) throw new Error(`Invalid unsubscribe address: ${to}`)
  const params = new URLSearchParams(query)
  const subject = (params.get('subject') ?? 'unsubscribe').slice(0, 200)
  const body = (params.get('body') ?? 'unsubscribe').slice(0, 1000)
  const from = await receivingAddress(recipients)
  await mailScript(`tell application "Mail"
	set msg to make new outgoing message with properties {subject:${quote(subject)}, content:${quote(body)}, visible:false${from ? `, sender:${quote(from)}` : ''}}
	tell msg to make new to recipient at end of to recipients with properties {address:${quote(to)}}
	send msg
end tell`)
  return `unsubscribe email to ${to}${from ? ` from ${from}` : ''}`
}

export async function unsubscribe(mailId?: number) {
  const { mailId: id, email } = await readMessage(mailId)
  const list = header(email.headers, 'list-unsubscribe')
  const post = header(email.headers, 'list-unsubscribe-post')
  const uris = listUris(list)
  const base = { mailId: id, subject: email.subject ?? '', from: email.from && 'address' in email.from ? email.from.address : '' }

  const https = uris.find((u) => u.toLowerCase().startsWith('https:'))
  const mailto = uris.find((u) => u.toLowerCase().startsWith('mailto:'))
  const recipients = ['to', 'cc', 'delivered-to', 'x-original-to'].map((k) => header(email.headers, k)).join(' ')
  const errors: string[] = []

  if (https && /list-unsubscribe=one-click/i.test(post)) {
    try {
      return { ...base, unsubscribed: true, method: await oneClick(new URL(https)) }
    } catch (error) {
      errors.push((error as Error).message)
    }
  }
  if (mailto) {
    try {
      return { ...base, unsubscribed: true, method: await unsubscribeByEmail(mailto, recipients) }
    } catch (error) {
      errors.push((error as Error).message)
    }
  }
  return {
    ...base,
    unsubscribed: false,
    reason: errors.length
      ? errors.join(' ')
      : uris.length
        ? 'The sender only offers an unsubscribe web page, which the hub does not open. Unsubscribe manually.'
        : 'This email has no List-Unsubscribe header, so there is no safe automatic way to unsubscribe.',
    ...(https && !mailto && !/one-click/i.test(post) ? { manualLink: https } : {})
  }
}
