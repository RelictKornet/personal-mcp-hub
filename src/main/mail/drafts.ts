// Saves email drafts in Apple Mail's Drafts mailbox. The hub never sends them: the script below has
// no send command, and a check at load time keeps it that way. The user reviews and sends in Mail.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Address } from 'postal-mime'
import { readMessage } from './files'

const run = promisify(execFile)

const MAX_QUOTE_CHARS = 10_000

/**
 * argv: subject, body, sender ("" for Mail's default), to and cc (one address per line).
 * Mail drops text set on a hidden `reply`, so replies are built as new messages too.
 */
const DRAFT_SCRIPT = `on run argv
	set subj to item 1 of argv
	set bodyText to item 2 of argv
	set fromAddr to item 3 of argv
	set toList to paragraphs of (item 4 of argv)
	set ccList to paragraphs of (item 5 of argv)
	tell application "Mail"
		set d to make new outgoing message with properties {visible:false, subject:subj, content:bodyText}
		if fromAddr is not "" then set sender of d to fromAddr
		repeat with addr in toList
			if (contents of addr) is not "" then tell d to make new to recipient at end of to recipients with properties {address:(contents of addr)}
		end repeat
		repeat with addr in ccList
			if (contents of addr) is not "" then tell d to make new cc recipient at end of cc recipients with properties {address:(contents of addr)}
		end repeat
		save d
		return subject of d
	end tell
end run`

/** The addresses of the Mail account an inbox message arrived in, one per line. */
const ACCOUNT_ADDRESSES_SCRIPT = `on run argv
	set mailId to (item 1 of argv) as integer
	tell application "Mail"
		set found to (messages of inbox whose id is mailId)
		if found is {} then return ""
		set AppleScript's text item delimiters to linefeed
		return (email addresses of account of mailbox of (item 1 of found)) as string
	end tell
end run`

// Drafts only: refuse to load if a send command ever slips into the script.
if (/\bsend\b/i.test(DRAFT_SCRIPT) || /\bsend\b/i.test(ACCOUNT_ADDRESSES_SCRIPT)) {
  throw new Error('The draft script must never send email.')
}

async function osascript(script: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await run('/usr/bin/osascript', ['-e', script, ...args], { timeout: 60_000 })
    return stdout.trim()
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? ''
    if (stderr.includes('-1743')) {
      throw new Error('Allow Personal MCP Hub to control Mail in System Settings → Privacy & Security → Automation.')
    }
    const message = stderr.match(/execution error: (.*?)(?: \(-?\d+\))?\s*$/s)?.[1]
    throw new Error(message?.trim() || stderr.trim() || (error as Error).message)
  }
}

const addressesOf = (list: Address[] | Address | undefined): string[] =>
  (Array.isArray(list) ? list : list ? [list] : []).flatMap((a) =>
    'group' in a && Array.isArray(a.group) ? a.group.map((g) => g.address) : 'address' in a && a.address ? [a.address] : []
  )

const clean = (list: string[] | undefined): string[] =>
  [...new Set((list ?? []).map((a) => a.trim()).filter((a) => /^[^\s@<>]+@[^\s@<>]+$/.test(a)))]

/** Plain text of an HTML-only email, for the quote. */
const htmlToText = (html: string): string =>
  html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>|<\/(p|div|tr|h\d|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*/g, '\n\n')
    .trim()

export interface DraftInput {
  /** Reply to this inbox email: recipients, "Re:" subject and the quoted original are filled in. */
  mailId?: number
  replyAll?: boolean
  to?: string[]
  cc?: string[]
  subject?: string
  body: string
}

export async function createDraft(input: DraftInput) {
  let to = clean(input.to)
  let cc = clean(input.cc)
  let subject = input.subject?.trim() ?? ''
  let body = input.body
  let from = ''

  if (input.mailId !== undefined) {
    const { email, mailId } = await readMessage(input.mailId)
    const own = (await osascript(ACCOUNT_ADDRESSES_SCRIPT, [String(mailId)])).split('\n').map((a) => a.trim().toLowerCase()).filter(Boolean)
    const isOwn = (a: string) => own.includes(a.toLowerCase())
    const recipients = [...addressesOf(email.to), ...addressesOf(email.cc)]
    // Sent from the address the email was sent to, so the reply comes from the right account.
    from = recipients.find(isOwn) ?? own[0] ?? ''
    if (to.length === 0) {
      const replyTo = addressesOf(email.replyTo)
      to = clean(replyTo.length ? replyTo : addressesOf(email.from))
      if (input.replyAll) cc = clean([...cc, ...recipients.filter((a) => !isOwn(a) && !to.includes(a))])
    }
    if (!subject) {
      const original = email.subject?.trim() ?? ''
      subject = /^(re|aw|antw|sv)\s*:/i.test(original) ? original : `Re: ${original}`
    }
    const text = (email.text?.trim() || htmlToText(email.html ?? '')).slice(0, MAX_QUOTE_CHARS)
    if (text) {
      const sender = addressesOf(email.from)[0] ?? ''
      const date = email.date ? new Date(email.date).toLocaleString('de-DE') : ''
      const quoted = text.split('\n').map((l) => `> ${l}`).join('\n')
      body = `${body.trimEnd()}\n\n${[date, sender].filter(Boolean).join(', ')}:\n${quoted}`
    }
  }

  if (to.length === 0) throw new Error('Give at least one recipient in "to", or a mail_id to reply to.')
  const saved = await osascript(DRAFT_SCRIPT, [subject, body, from, to.join('\n'), cc.join('\n')])
  return {
    saved: 'Draft saved in Apple Mail (Drafts mailbox). It was not sent: the user reviews and sends it in Mail.',
    subject: saved || subject,
    to,
    ...(cc.length ? { cc } : {}),
    ...(from ? { from } : {})
  }
}
