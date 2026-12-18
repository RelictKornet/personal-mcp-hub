# Personal MCP Hub

A small macOS app that connects your apps and accounts and exposes them to Claude Code through one local MCP server.

- **Entities:** create one for each part of your life or work (e.g. *Work*, *University*, *Private*) and add its
  integrations. Choose in a dropdown what each integration is used as: *To-Do List*, *Project Management*,
  *Data Storage*, *Calendar* and/or *AI Tool*. The set is fixed and each category's meaning is told to Claude, together
  with every account's role, in the server instructions, `list_accounts`, each tool's description and the email
  agent's prompt. Accounts are named after their entity, so Claude knows which list belongs to what.
- **Access per account:** for Claude (Claude Code in the terminal and other MCP clients) and, separately, for the
  email agent: *No access*, *Read*, *Write* or *Read & write*. Tools are offered only for accounts that allow them:
  read tools need read access, every other tool needs write access. *Admin (sensitive)* tools (delete, share,
  overwrite, clear, upload from the Mac, raw Sheets batch updates, and Notion's delete/cancel tools) need the separate
  access level *Admin (sensitive)*, which no account has by default. In an account's **Settings** every tool is listed
  under Read, Write or Admin (sensitive) and can be switched off per account for Claude and the email agent. The email agent identifies itself with the
  `X-Hub-Caller: mail-agent` header.
- **Integrations:** Google Calendar, Google Tasks, Google Sheets and Google Drive (Google sign-in), Notion (through
  Notion's official remote MCP server, browser sign-in, no setup) and local folders on your Mac. Several accounts per app.
- **Limits per account:** one Drive folder or file, one spreadsheet or folder of spreadsheets, one local folder or file,
  one task list or calendar; notes for Claude.
- **Email agent:** turns new Apple Mail messages into tasks, events and saved files, with a searchable history and a
  chat about every processed email.

Everything runs locally. Credentials (OAuth tokens, API keys) live in the macOS Keychain (service "Personal MCP Hub").
Only non-secret metadata is kept in SQLite at `~/Library/Application Support/Personal MCP Hub/hub.db`.
The app starts empty: no entities, no accounts. See [Your setup stays on your Mac](#your-setup-stays-on-your-mac).

## Run

Requires macOS (Intel or Apple silicon), Node.js 22+ and [Claude Code](https://docs.anthropic.com/en/docs/claude-code).

```sh
npm install
npm run dev       # development with hot reload
npm start         # build and run the production bundle
npm run dist      # dist/Personal MCP Hub-<version>-universal.dmg and .zip, for any Mac
npm run dist:app  # only the app: dist/mac-universal/Personal MCP Hub.app
```

The build is universal (runs natively on Intel and Apple silicon) and ad-hoc signed, so no Apple developer account
is needed. `npm install` fetches the Keychain module for both chip types (`scripts/prepare.mjs`). A copy built on
your own Mac just opens. A copy downloaded or AirDropped from elsewhere is blocked by Gatekeeper the first time:
right-click the app → **Open**, or run `xattr -dr com.apple.quarantine "/Applications/Personal MCP Hub.app"`.
After each new build macOS asks once for the Keychain password: click **Always Allow**.

The app keeps running when its window is closed so the MCP server stays reachable. Quit it with ⌘Q.

## Your setup stays on your Mac

The code contains nothing of your setup, and the repository never gets any of it:

| What | Where |
| --- | --- |
| Sign-ins, OAuth tokens, API keys, the Google client, the Claude token | macOS Keychain, service "Personal MCP Hub" |
| Entities, accounts, categories, access, settings, email history | `~/Library/Application Support/Personal MCP Hub/hub.db` |
| Private additions (your own tools, a built-in Google client) | `~/Library/Application Support/Personal MCP Hub/private/*.ts` |

**Moving to another Mac:** on the home screen under **Setup**, click **Export…**, choose a password, and copy the
`.hubsetup` file to the other Mac (AirDrop, USB stick). There, install the hub, click **Import…** and enter the
password. The file is encrypted (AES-256-GCM, key from scrypt) and holds all of the above. Folder paths under your
home folder are adjusted to the new Mac. The email agent stays off on the imported Mac so two Macs never handle the
same emails: switch it on there, or use **Scan unread emails** when the other Mac's agent stopped. Re-register with
Claude Code on the new Mac (Claude Code page). Never commit a `.hubsetup` file (`.gitignore` excludes it).

## Google sign-in

Google needs an OAuth client to let an app sign in. There are two ways:

- **A build with a built-in client:** whoever builds the app can put a client into
  `~/Library/Application Support/Personal MCP Hub/private/google-client.ts` (never in the repository), so the people
  using that build just sign in:

  ```ts
  import type { HubExtension } from '../extensions'
  export const extension: HubExtension = { googleClient: { clientId: '…', clientSecret: '…' } }
  ```

- **Your own client:** with no built-in client, the app asks for one the first time you add a Google app:

  1. Open [Google Cloud Console](https://console.cloud.google.com/), create a project.
  2. **APIs & Services → Library**: enable the *Google Calendar API*, *Google Tasks API*, *Google Sheets API* and *Google Drive API*.
  3. **OAuth consent screen** (Google Auth Platform → Branding / Audience): user type *External*, fill in the app name and a support email.
  4. **Credentials → Create credentials → OAuth client ID**, type **Desktop app**.
  5. In the hub open an entity, click **Add integration**, pick a Google app and paste the client ID and secret when asked.

**Keep sign-ins from expiring:** while the consent screen's publishing status is *Testing*, Google ends every
sign-in after 7 days. Click **Publish app** (Audience page) once. Google then shows an "unverified app" notice during
sign-in (*Advanced → Go to …*), and sign-ins stay valid. The hub renews all sign-ins every few hours, and lists any
that Google no longer accepts under **To do** on its home screen, with a Reconnect button.

## Google Sheets and Drive

The `sheets_*` tools create spreadsheets and read, write and format sheets (`sheets_batch_update` takes raw
`spreadsheets.batchUpdate` requests). The `drive_*` tools search, read, create, move and rename files. In an account's
**Settings** you can limit it to one spreadsheet, file or folder, chosen in a Drive browser or by pasting a link.
Without a limit, Sheets can use every spreadsheet the Google account can open, including those shared with it.
A Drive account limited to a folder may still use everything shared with it (shared folders, shared drives) unless
*Shared with me* is set to *No shared files*. Shortcuts to shared folders count as part of the folder they are in.

## Email agent

Turns new Apple Mail messages into tasks and events in your connected apps, and can save attachments or the
email itself as a PDF, following instructions you edit in the app.

**Files.** The tools `mail_list_attachments`, `mail_save_attachments` and `mail_save_as_pdf` read the email's raw source
from Mail and save into the files folder chosen in the app (default `~/Documents/Email Files`). They take the email's
Mail-ID (the agent gets it in the email header) or use the email selected in Mail, so they work from Claude Code too.
Paths can't leave the files folder, existing files are never overwritten, saved attachments keep their original file
extension, and PDFs are rendered in a hidden window with JavaScript off. Allow *Save attachments & PDFs* to let the agent
use them.

**Unsubscribe.** `mail_unsubscribe` uses only the email's `List-Unsubscribe` header: a one-click HTTPS POST when the
sender supports RFC 8058 (`List-Unsubscribe-Post`), otherwise an unsubscribe email sent through Mail from the address
the newsletter went to. Links in the email body and unsubscribe web pages are never opened, and requests to local or
private network addresses are refused. Allow *Unsubscribe from newsletters* and say in the instructions
which senders to unsubscribe from.

**Drafts.** `mail_create_draft` saves an email in Mail's Drafts mailbox and never sends it: the hub has no send
command for drafts, you review and send them in Mail. With a Mail-ID it drafts a reply (sender as recipient, "Re:"
subject, the account the email arrived in, the original quoted). Allow *Draft replies* and say in the instructions
which emails to draft replies for.

**Links back to the email.** Every task the agent creates links to the processed email in the hub
(`http://127.0.0.1:<port>/open/email/<id>`): opening it shows that email, its steps and its chat in the hub window.
The hub adds the link to Google Tasks notes itself, and tells the agent to put it in tasks it creates elsewhere.

1. Click **Install Mail script**. It is compiled into `~/Library/Application Scripts/com.apple.mail/Personal MCP Hub.scpt`.
2. In Mail open **Settings → Rules → Add Rule**, choose which messages count, and set the action to
   **Run AppleScript → Personal MCP Hub**. Mail must be open for rules to run.
3. Edit the instructions, pick where tasks may go, and click **Turn on**.

Mail runs rules before a new message is in the inbox, and sometimes hands the script the wrong message, so the rule
only signals the hub (it touches `~/Library/Application Support/Personal MCP Hub/mail-inbox/trigger`). The hub then
looks up new inbox messages itself, a few seconds and again a minute after each signal; it never polls Mail.
It processes them in the order Mail received them, skips any Message-ID it has already handled and anything
received before the agent was turned on, and runs `claude -p` once per email, one email at a time. This needs
permission to control Mail (macOS asks once). Each run is locked down: no built-in
tools, no settings files, no other MCP servers, and the hub only lists the task tools for the selected apps
(`X-Hub-Tools` header), which are also the only ones allowed. Each run is capped at $0.50; a typical email costs
about $0.03 with Sonnet. Emails that arrive while the agent is off are dropped. **Process selected email** runs the
agent on the message selected in Mail, even while it is off (macOS asks once to let the hub control Mail).
Each processed email is kept with the agent's steps and result, so you can open it, search the history and
continue in a chat (`claude --resume`) to ask questions or have it handled differently.

## Claude Code

Click **Register automatically** in the app, or run the command it shows:

```sh
claude mcp add --transport http --scope user personal-mcp-hub http://127.0.0.1:47821/mcp \
  --header "Authorization: Bearer <token>"
```

The server listens only on `127.0.0.1`, requires the bearer token (generated on first start and kept
in the Keychain) and rejects browser requests. New Claude Code sessions see these tools:

| Tool | What it does |
|---|---|
| `list_accounts` | All connected accounts with app, entity, categories, identity and limits |
| `calendar_list_calendars`, `calendar_list_events`, `calendar_create_event` | Google Calendar |
| `tasks_list_tasklists`, `tasks_list_tasks`, `tasks_create_task`, `tasks_update_task`, `tasks_delete_task` | Google Tasks |
| `sheets_find_spreadsheets`, `sheets_create_spreadsheet`, `sheets_get_spreadsheet`, `sheets_get_values`, `sheets_update_values`, `sheets_append_values`, `sheets_add_tab`, `sheets_batch_update` | Google Sheets |
| `drive_search`, `drive_list_folder`, `drive_read_file`, `drive_create_file`, `drive_create_folder`, `drive_move_rename` | Google Drive |
| `folder_list`, `folder_read`, `folder_search`, `folder_write` | Local folders |
| `mail_list_attachments`, `mail_save_attachments`, `mail_save_as_pdf`, `mail_unsubscribe`, `mail_create_draft` | Apple Mail |
| `notion-*` | Notion's own tools (e.g. `notion-search`, `notion-create-pages`) |

Every tool takes an optional `account` argument (account name, i.e. the entity, or identity; `hub_account` if the
app's tool already has an `account` field). It can be omitted when only one account is connected for
that app. Tools only appear for apps with at least one account.

If a sign-in expires, the account shows an error and a **Reconnect** button.

## Architecture

```
src/
  main/                   Electron main process
    index.ts              app lifecycle, window, IPC, state broadcast
    accounts.ts           integrations, add/move/remove/reconnect, account settings and limits
    db.ts                 SQLite (node:sqlite): entities, categories, accounts, email history, settings
    keychain.ts           macOS Keychain via @napi-rs/keyring
    claude.ts             Claude Code CLI registration and status from ~/.claude.json
    mail/                 email agent: Mail rule AppleScript, inbox watcher, headless Claude Code runs
    executables.ts        finds claude / npx / uvx despite the minimal PATH of Finder-launched apps
    mcp/server.ts         the hub's Streamable HTTP MCP server (stateless) + OAuth callback route
    oauth/                OAuth providers for built-in services (google.ts: loopback + PKCE)
    services/             built-in services: one file each with auth + tools
    connectors/           remote MCP servers such as Notion: OAuth (oauth.ts), client connections (upstream.ts)
    setup.ts              export/import of the whole setup as one encrypted file
    private/              your own additions, copied in at build time, ignored by git (see below)
  preload/                contextBridge API exposed to the UI
  renderer/               React UI
  shared/types.ts         types shared by main and renderer
```

### Adding an app

1. Create `src/main/services/<name>.ts` exporting a `ServiceDefinition`: id, name, publisher, `auth`
   (`oauth` with a provider and scopes, `apiKey` with header and identify functions, or `folder`), optional
   `settings` (e.g. a folder or file to limit the account to) and a list of tools made with `defineTool`
   (a zod input shape plus `run(args, api)`, where `api` is an authorized fetch client for the selected account).
2. Add it to the list in `src/main/services/index.ts`.
3. For a new OAuth provider, add an `OAuthProvider` in `src/main/oauth/` and register it in
   `src/main/oauth/index.ts`.

The hub adds the `account` parameter, account resolution, limits, error handling and the UI automatically.

### Private additions

Tools that only make sense for you, such as tools for one specific team spreadsheet, go into
`~/Library/Application Support/Personal MCP Hub/private/*.ts` (or the folder in `HUB_PRIVATE_DIR`). Each file exports
`extension: HubExtension` (see `src/main/extensions.ts`) with extra Google Sheets tools, email agent permissions or a
built-in Google client. Every install and build copies them into `src/main/private/`, which git ignores, so they are
built into your copy only. Write their imports as if the file sat in `src/main/private/` (e.g. `'../extensions'`).
They travel with **Export…/Import…**.
