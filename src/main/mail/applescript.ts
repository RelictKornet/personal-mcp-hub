// AppleScript for the email agent. Messages are passed as plain text: header lines, a blank line, the body.

const MAX_BODY_CHARS = 20_000

const quote = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

/** Shared by the scripts that read one message. */
const FORMAT_HANDLER = `
on formatMessage(m)
	tell application "Mail"
		set accountName to ""
		try
			set accountName to name of account of mailbox of m
		end try
		set msgBody to ""
		try
			set msgBody to content of m
		end try
		set messageId to ""
		try
			set messageId to message id of m
		end try
		set attachmentNames to ""
		try
			repeat with a in (mail attachments of m)
				if attachmentNames is not "" then set attachmentNames to attachmentNames & "; "
				set attachmentNames to attachmentNames & (name of a)
			end repeat
		end try
		if attachmentNames is "" then set attachmentNames to "none"
		if (length of msgBody) > ${MAX_BODY_CHARS} then set msgBody to text 1 thru ${MAX_BODY_CHARS} of msgBody
		return "From: " & (sender of m) & linefeed & "Account: " & accountName & linefeed & "Subject: " & (subject of m) & linefeed & "Date: " & ((date received of m) as string) & linefeed & "Message-ID: " & messageId & linefeed & "Mail-ID: " & (id of m) & linefeed & "Attachments: " & attachmentNames & linefeed & linefeed & msgBody
	end tell
end formatMessage
`

/**
 * The script a Mail rule runs. It only signals the hub: Mail runs rules before a new message is in
 * the inbox and sometimes hands the script the wrong message, so the hub looks up new mail itself.
 */
export function mailRuleScript(inboxDir: string): string {
  return `-- Installed by Personal MCP Hub. Tells the hub's email agent that new mail arrived.
using terms from application "Mail"
	on perform mail action with messages theMessages for rule theRule
		try
			do shell script "touch " & quoted form of ${quote(`${inboxDir}/trigger`)}
		end try
	end perform mail action with messages
end using terms from
`
}

/**
 * Lists inbox messages received in the last `seconds`, one per line:
 * "<received offset seconds>\t<Mail id>\t<Message-ID>\t<read: true|false>". Receive times are computed in the shell because
 * AppleScript integers overflow at 2^29 and its date strings depend on the locale.
 */
export function recentMessagesScript(seconds: number): string {
  // Each property is fetched for all messages at once: one request to Mail instead of four per message.
  return `set nowEpoch to (do shell script "date +%s")
tell application "Mail"
	set nowDate to current date
	set recent to (a reference to (messages of inbox whose date received > (nowDate - ${Math.ceil(seconds)})))
	set msgIds to id of recent
	set recvTimes to date received of recent
	set msgKeys to message id of recent
	set readFlags to read status of recent
end tell
set out to ""
repeat with i from 1 to count of msgIds
	try
		set out to out & (((item i of recvTimes) - nowDate) as integer) & tab & (item i of msgIds) & tab & (item i of msgKeys) & tab & ((item i of readFlags) as string) & linefeed
	end try
end repeat
return nowEpoch & linefeed & out`
}

/**
 * Lists every unread inbox message, in the format of recentMessagesScript but without the read flag.
 * Unread is what no device handled yet: the agent marks processed mail as read, and Mail syncs that.
 */
export function unreadMessagesScript(): string {
  return `set nowEpoch to (do shell script "date +%s")
tell application "Mail"
	set nowDate to current date
	set unread to (a reference to (messages of inbox whose read status is false))
	set msgIds to id of unread
	set recvTimes to date received of unread
	set msgKeys to message id of unread
end tell
set out to ""
repeat with i from 1 to count of msgIds
	try
		set out to out & (((item i of recvTimes) - nowDate) as integer) & tab & (item i of msgIds) & tab & (item i of msgKeys) & linefeed
	end try
end repeat
return nowEpoch & linefeed & out`
}

/**
 * Starts Mail if needed and has it fetch new mail, so read marks made on another device are in.
 * Returns "true" when Mail was already running.
 */
export function checkMailScript(): string {
  return `set wasRunning to application "Mail" is running
tell application "Mail" to check for new mail
return wasRunning as string`
}

/** Returns the inbox message with this Mail id, or "" when it is gone. */
export function messageByIdScript(mailId: number): string {
  return `tell application "Mail"
	set found to (messages of inbox whose id is ${Math.trunc(mailId)})
	if found is {} then return ""
	set m to item 1 of found
end tell
return my formatMessage(m)
${FORMAT_HANDLER}`
}

/** Returns the message selected in Mail, or "" when nothing is selected. */
export function selectedMessageScript(): string {
  return `tell application "Mail"
	set picked to selection
	if picked is {} then return ""
	set m to item 1 of picked
end tell
return my formatMessage(m)
${FORMAT_HANDLER}`
}

/**
 * Returns "<Mail id>\n<raw RFC 822 source>" of one message: the inbox message with this Mail id
 * (or the selected message with it), or the message selected in Mail when `mailId` is undefined.
 */
export function messageSourceScript(mailId?: number): string {
  const id = mailId === undefined ? 0 : Math.trunc(mailId)
  return `tell application "Mail"
	set m to missing value
	if ${id} is 0 then
		set picked to selection
		if picked is {} then error "Select an email in Mail first, or pass its Mail-ID."
		set m to item 1 of picked
	else
		set found to (messages of inbox whose id is ${id})
		if found is not {} then
			set m to item 1 of found
		else
			repeat with candidate in (selection)
				if (id of candidate) is ${id} then set m to contents of candidate
			end repeat
		end if
	end if
	if m is missing value then error "No email with Mail-ID ${id} in the inbox or the selection in Mail."
	return ((id of m) as string) & linefeed & (source of m)
end tell`
}

/**
 * Marks inbox messages as read in Mail, so processed ones look handled and only unprocessed ones
 * keep their unread dot. Messages that left the inbox are skipped. Returns how many were marked.
 */
export function markReadScript(mailIds: number[]): string {
  const ids = mailIds.map((id) => Math.trunc(id)).filter((id) => id > 0)
  return `set marked to 0
tell application "Mail"
	repeat with targetId in {${ids.join(', ')}}
		try
			set found to (messages of inbox whose id is (targetId as integer))
			if found is not {} then
				set read status of (item 1 of found) to true
				set marked to marked + 1
			end if
		end try
	end repeat
end tell
return marked as string`
}
