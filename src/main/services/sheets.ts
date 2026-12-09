import { z } from 'zod'
import { extensions } from '../extensions'
import { driveBrowse, driveResolve, isInside } from './drive'
import { defineTool, type ApiClient, type ServiceDefinition } from './types'

const API = 'https://sheets.googleapis.com/v4/spreadsheets'

const SHEET_MIME = 'application/vnd.google-apps.spreadsheet'
const spreadsheetId = z
  .string()
  .optional()
  .describe('Spreadsheet id, the part after /d/ in the sheet URL. Omit to use the spreadsheet chosen for the account in the hub.')

/**
 * The spreadsheet to use. When the account is limited to one spreadsheet that is the only one;
 * when it is limited to a folder, the spreadsheet must be inside it.
 */
async function sheetFor(given: string | undefined, api: ApiClient): Promise<string> {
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
      description: 'Read a range. render "FORMATTED_VALUE" shows what the UI shows; "FORMULA" shows formulas.',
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
      name: 'sheets_batch_update',
      title: 'Batch update',
      description:
        'Send raw spreadsheets.batchUpdate requests (formatting, tabs, merges, conditional formats, charts, notes). Applied in order, all or nothing.',
      input: { spreadsheetId, requests: z.array(z.record(z.string(), z.unknown())) },
      readOnly: false,
      async run(args, api) {
        return api.json(`${API}/${encodeURIComponent(await sheetFor(args.spreadsheetId, api))}:batchUpdate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requests: args.requests })
        })
      }
    })
  ]
}


// Personal additions (src/main/private/).
sheetsService.tools.push(...extensions.flatMap((e) => e.sheetsTools ?? []))
