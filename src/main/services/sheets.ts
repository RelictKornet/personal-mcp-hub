import { z } from 'zod'
import { extensions } from '../extensions'
import { driveBrowse, driveResolve, isInside, q } from './drive'
import { defineTool, type ApiClient, type ServiceDefinition } from './types'

const API = 'https://sheets.googleapis.com/v4/spreadsheets'

const SHEET_MIME = 'application/vnd.google-apps.spreadsheet'
const spreadsheetId = z
  .string()
  .optional()
  .describe('Spreadsheet id (the part after /d/ in the sheet URL) or the whole link. Omit to use the spreadsheet chosen for the account in the hub.')

/** The id from a pasted Sheets link, or the id itself. */
const idOf = (value: string): string => value.match(/\/d\/([\w-]{20,})/)?.[1] ?? value.trim()

/**
 * The spreadsheet to use. When the account is limited to one spreadsheet that is the only one;
 * when it is limited to a folder, the spreadsheet must be inside it.
 */
async function sheetFor(link: string | undefined, api: ApiClient): Promise<string> {
  const given = link ? idOf(link) : undefined
  const chosen = api.settings?.spreadsheet
  const kind = api.settings?.spreadsheetKind
  const name = api.settings?.spreadsheetName
  if (chosen && kind === 'file') {
    if (given && given !== chosen) throw new Error(`This Sheets account is limited to the spreadsheet "${name}" (id ${chosen}).`)
    return chosen
  }
  if (!given) throw new Error('Give the spreadsheetId.')
  if (chosen && kind === 'folder' && !(await isInside(api, given, chosen))) {
    throw new Error(`This Sheets account is limited to the folder "${name}"; that spreadsheet is outside it.`)
  }
  return given
}
const cells = z
  .array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])))
  .describe('Rows of cells. Strings starting with "=" become formulas; input is parsed like typing into the Sheets UI. null skips a cell.')

const valuesUrl = (id: string, range: string): string =>
  `${API}/${encodeURIComponent(id)}/values/${encodeURIComponent(range)}`

/** Sends batchUpdate requests to a spreadsheet the account may use. */
async function batch<T = unknown>(api: ApiClient, spreadsheet: string | undefined, requests: Record<string, unknown>[]): Promise<T> {
  return api.json<T>(`${API}/${encodeURIComponent(await sheetFor(spreadsheet, api))}:batchUpdate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requests })
  })
}

export const sheetsService: ServiceDefinition = {
  id: 'google-sheets',
  name: 'Google Sheets',
  publisher: 'Google',
  description: 'Create, read, write and format spreadsheets.',
  // Seeing file names in Drive lets the user pick a spreadsheet or folder; it gives no access to file contents.
  auth: {
    type: 'oauth',
    provider: 'google',
    scopes: ['https://www.googleapis.com/auth/spreadsheets', 'https://www.googleapis.com/auth/drive.metadata.readonly']
  },
  settings: [
    {
      def: {
        key: 'spreadsheet',
        label: 'Spreadsheet or folder',
        description: 'Limit Claude to one spreadsheet, or to the spreadsheets in one folder. Without one, Claude can use any spreadsheet you give it.',
        kind: 'drive-item',
        accept: 'both',
        emptyLabel: 'Any spreadsheet'
      },
      options: (api, parentId) => driveBrowse(api, parentId, 'both', [SHEET_MIME]),
      async resolve(api, id) {
        try {
          return await driveResolve(api, id)
        } catch {
          // Without the Drive permission, a spreadsheet can still be looked up through Sheets.
          const sheet = await api.json<{ properties: { title: string } }>(`${API}/${encodeURIComponent(id)}?fields=properties.title`)
          return { id, label: sheet.properties.title, kind: 'file' }
        }
      }
    }
  ],
  tools: [
    defineTool({
      name: 'sheets_find_spreadsheets',
      title: 'Find spreadsheets',
      description:
        'Find Google Sheets by name, newest first: your own, those shared with you and those in shared drives. Without a query, lists the most recently changed ones.',
      input: {
        query: z.string().optional().describe('Words in the spreadsheet name.'),
        limit: z.number().int().min(1).max(100).default(25)
      },
      readOnly: true,
      async run(args, api) {
        const chosen = api.settings?.spreadsheet
        if (chosen && api.settings?.spreadsheetKind === 'file') {
          return { spreadsheets: [{ id: chosen, name: api.settings?.spreadsheetName }], limitedTo: 'this spreadsheet' }
        }
        const words = (args.query ?? '').trim().split(/\s+/).filter(Boolean)
        const params = new URLSearchParams({
          q: [`mimeType = ${q(SHEET_MIME)}`, 'trashed = false', ...words.map((w) => `name contains ${q(w)}`)].join(' and '),
          fields: 'files(id,name,modifiedTime,webViewLink,owners(emailAddress),ownedByMe)',
          pageSize: String(chosen ? 100 : args.limit),
          orderBy: 'modifiedTime desc',
          includeItemsFromAllDrives: 'true',
          supportsAllDrives: 'true',
          corpora: 'allDrives'
        })
        let files: { id: string; name: string; modifiedTime: string; webViewLink: string; owners?: { emailAddress: string }[]; ownedByMe?: boolean }[]
        try {
          files = (await api.json<{ files: typeof files }>(`https://www.googleapis.com/drive/v3/files?${params}`)).files
        } catch (error) {
          if (/\b403\b|insufficient|scope/i.test((error as Error).message)) {
            throw new Error('This Sheets account may not list spreadsheets yet: click Reconnect on it in the hub once. A spreadsheet link or id works without that.')
          }
          throw error
        }
        if (chosen) {
          const inside = []
          for (const f of files) if (inside.length < args.limit && (await isInside(api, f.id, chosen))) inside.push(f)
          files = inside
        }
        return {
          spreadsheets: files.map((f) => ({
            id: f.id,
            name: f.name,
            modified: f.modifiedTime,
            link: f.webViewLink,
            ...(f.ownedByMe === false && f.owners?.[0] ? { sharedBy: f.owners[0].emailAddress } : {})
          })),
          ...(chosen ? { limitedTo: `folder "${api.settings?.spreadsheetName}"` } : {})
        }
      }
    }),
    defineTool({
      name: 'sheets_create_spreadsheet',
      title: 'Create spreadsheet',
      description: 'Create a new Google Sheet. Optionally name its tabs; the first tab gets sheetId 0.',
      input: {
        title: z.string(),
        tabs: z.array(z.string()).optional().describe('Tab names in order. Defaults to one tab "Sheet1".'),
        locale: z.string().optional().describe('Spreadsheet locale, e.g. "de_DE" or "en_US".')
      },
      readOnly: false,
      async run(args, api) {
        if (api.settings?.spreadsheet) {
          throw new Error(`This Sheets account is limited to "${api.settings.spreadsheetName}"; create new spreadsheets in Google Drive or remove the limit in the hub.`)
        }
        const body = {
          properties: { title: args.title, ...(args.locale ? { locale: args.locale } : {}) },
          sheets: (args.tabs ?? ['Sheet1']).map((title, index) => ({ properties: { sheetId: index, title, index } }))
        }
        const res = await api.json<{
          spreadsheetId: string
          spreadsheetUrl: string
          sheets: { properties: { sheetId: number; title: string } }[]
        }>(API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
        return {
          spreadsheetId: res.spreadsheetId,
          url: res.spreadsheetUrl,
          tabs: res.sheets.map((s) => s.properties)
        }
      }
    }),
    defineTool({
      name: 'sheets_get_spreadsheet',
      title: 'Get spreadsheet',
      description: 'Read spreadsheet metadata: title and every tab with its sheetId and size.',
      input: { spreadsheetId },
      readOnly: true,
      async run(args, api) {
        return api.json(`${API}/${encodeURIComponent(await sheetFor(args.spreadsheetId, api))}?fields=spreadsheetId,spreadsheetUrl,properties.title,sheets.properties`)
      }
    }),
    defineTool({
      name: 'sheets_get_values',
      title: 'Get values',
      description:
        'Read a range. render "FORMATTED_VALUE" shows what the UI shows; "FORMULA" shows formulas. For large tables read in blocks of rows, e.g. "\'Data\'!A1:Z500", then A501:Z1000.',
      input: {
        spreadsheetId,
        range: z.string().describe("A1 range with tab name, e.g. \"'Plan'!A1:F40\"."),
        render: z.enum(['FORMATTED_VALUE', 'UNFORMATTED_VALUE', 'FORMULA']).default('FORMATTED_VALUE')
      },
      readOnly: true,
      async run(args, api) {
        return api.json(`${valuesUrl(await sheetFor(args.spreadsheetId, api), args.range)}?valueRenderOption=${args.render}`)
      }
    }),
    defineTool({
      name: 'sheets_update_values',
      title: 'Update values',
      description: 'Write values and formulas into a range, starting at its top-left cell.',
      input: { spreadsheetId, range: z.string(), values: cells },
      readOnly: false,
      async run(args, api) {
        return api.json(`${valuesUrl(await sheetFor(args.spreadsheetId, api), args.range)}?valueInputOption=USER_ENTERED`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ range: args.range, majorDimension: 'ROWS', values: args.values })
        })
      }
    }),
    defineTool({
      name: 'sheets_append_values',
      title: 'Append rows',
      description: 'Add rows below the last filled row of a table, e.g. range "\'Tasks\'!A:F". Existing rows are never overwritten.',
      input: { spreadsheetId, range: z.string().describe("The tab or table to append to, e.g. \"'Tasks'!A:F\"."), values: cells },
      readOnly: false,
      async run(args, api) {
        return api.json(
          `${valuesUrl(await sheetFor(args.spreadsheetId, api), args.range)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ majorDimension: 'ROWS', values: args.values })
          }
        )
      }
    }),
    defineTool({
      name: 'sheets_add_tab',
      title: 'Add tab',
      description: 'Add a new tab (sheet) to an existing spreadsheet and return its sheetId.',
      input: {
        spreadsheetId,
        title: z.string().describe('Name of the new tab.'),
        rows: z.number().int().min(1).max(100_000).optional().describe('Number of rows, default 1000.'),
        columns: z.number().int().min(1).max(1000).optional().describe('Number of columns, default 26.')
      },
      readOnly: false,
      async run(args, api) {
        const grid = args.rows || args.columns ? { gridProperties: { rowCount: args.rows ?? 1000, columnCount: args.columns ?? 26 } } : {}
        const res = await api.json<{ replies: { addSheet: { properties: { sheetId: number; title: string; index: number } } }[] }>(
          `${API}/${encodeURIComponent(await sheetFor(args.spreadsheetId, api))}:batchUpdate`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ requests: [{ addSheet: { properties: { title: args.title, ...grid } } }] })
          }
        )
        return res.replies[0].addSheet.properties
      }
    }),
    defineTool({
      name: 'sheets_batch_update',
      title: 'Batch update',
      description:
        'Send raw spreadsheets.batchUpdate requests (formatting, tabs, merges, conditional formats, charts, notes). Applied in order, all or nothing. Can also delete tabs and data, so it counts as admin; prefer the specific tools.',
      input: { spreadsheetId, requests: z.array(z.record(z.string(), z.unknown())) },
      readOnly: false,
      sensitive: true,
      async run(args, api) {
        return api.json(`${API}/${encodeURIComponent(await sheetFor(args.spreadsheetId, api))}:batchUpdate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requests: args.requests })
        })
      }
    }),
    defineTool({
      name: 'sheets_rename_spreadsheet',
      title: 'Rename spreadsheet',
      description: 'Change the title of a spreadsheet.',
      input: { spreadsheetId, title: z.string().min(1) },
      readOnly: false,
      async run(args, api) {
        await batch(api, args.spreadsheetId, [{ updateSpreadsheetProperties: { properties: { title: args.title }, fields: 'title' } }])
        return { title: args.title }
      }
    }),
    defineTool({
      name: 'sheets_rename_tab',
      title: 'Rename tab',
      description: 'Rename a tab. sheetId comes from sheets_get_spreadsheet.',
      input: { spreadsheetId, sheetId: z.number().int(), title: z.string().min(1) },
      readOnly: false,
      async run(args, api) {
        await batch(api, args.spreadsheetId, [{ updateSheetProperties: { properties: { sheetId: args.sheetId, title: args.title }, fields: 'title' } }])
        return { sheetId: args.sheetId, title: args.title }
      }
    }),
    defineTool({
      name: 'sheets_copy_tab',
      title: 'Copy tab',
      description: 'Duplicate a tab inside the same spreadsheet.',
      input: { spreadsheetId, sheetId: z.number().int(), newTitle: z.string().optional() },
      readOnly: false,
      async run(args, api) {
        const res = await batch<{ replies: { duplicateSheet: { properties: unknown } }[] }>(api, args.spreadsheetId, [
          { duplicateSheet: { sourceSheetId: args.sheetId, ...(args.newTitle ? { newSheetName: args.newTitle } : {}) } }
        ])
        return res.replies[0].duplicateSheet.properties
      }
    }),
    defineTool({
      name: 'sheets_insert_rows_columns',
      title: 'Insert rows or columns',
      description: 'Insert empty rows or columns. Indexes start at 0: rows 0–1 are rows 1 and 2 in the UI, columns 0–1 are A and B.',
      input: {
        spreadsheetId,
        sheetId: z.number().int(),
        dimension: z.enum(['ROWS', 'COLUMNS']),
        startIndex: z.number().int().min(0),
        count: z.number().int().min(1).max(10_000)
      },
      readOnly: false,
      async run(args, api) {
        const range = { sheetId: args.sheetId, dimension: args.dimension, startIndex: args.startIndex, endIndex: args.startIndex + args.count }
        await batch(api, args.spreadsheetId, [{ insertDimension: { range, inheritFromBefore: args.startIndex > 0 } }])
        return { inserted: range }
      }
    }),
    defineTool({
      name: 'sheets_clear_values',
      title: 'Clear range',
      description: 'Remove all values (not formatting) from a range.',
      input: { spreadsheetId, range: z.string().describe("A1 range with tab name, e.g. \"'Plan'!A2:F\".") },
      readOnly: false,
      sensitive: true,
      async run(args, api) {
        return api.json(`${valuesUrl(await sheetFor(args.spreadsheetId, api), args.range)}:clear`, { method: 'POST' })
      }
    }),
    defineTool({
      name: 'sheets_delete_rows_columns',
      title: 'Delete rows or columns',
      description: 'Delete rows or columns with their contents. Indexes start at 0 (row 0 is row 1 in the UI).',
      input: {
        spreadsheetId,
        sheetId: z.number().int(),
        dimension: z.enum(['ROWS', 'COLUMNS']),
        startIndex: z.number().int().min(0),
        count: z.number().int().min(1).max(10_000)
      },
      readOnly: false,
      sensitive: true,
      async run(args, api) {
        const range = { sheetId: args.sheetId, dimension: args.dimension, startIndex: args.startIndex, endIndex: args.startIndex + args.count }
        await batch(api, args.spreadsheetId, [{ deleteDimension: { range } }])
        return { deleted: range }
      }
    }),
    defineTool({
      name: 'sheets_delete_tab',
      title: 'Delete tab',
      description: 'Delete a tab with everything on it.',
      input: { spreadsheetId, sheetId: z.number().int() },
      readOnly: false,
      sensitive: true,
      async run(args, api) {
        await batch(api, args.spreadsheetId, [{ deleteSheet: { sheetId: args.sheetId } }])
        return { deleted: args.sheetId }
      }
    })
  ]
}


// Personal additions (src/main/private/).
sheetsService.tools.push(...extensions.flatMap((e) => e.sheetsTools ?? []))
