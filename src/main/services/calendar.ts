import { z } from 'zod'
import { defineTool, type ApiClient, type ServiceDefinition } from './types'

const API = 'https://www.googleapis.com/calendar/v3'

interface EventTime {
  date?: string
  dateTime?: string
  timeZone?: string
}

interface CalendarEvent {
  id: string
  status: string
  summary?: string
  description?: string
  location?: string
  start: EventTime
  end: EventTime
  htmlLink: string
  attendees?: { email: string; responseStatus?: string }[]
  organizer?: { email: string }
}

const summarize = (e: CalendarEvent) => ({
  id: e.id,
  summary: e.summary ?? '(no title)',
  start: e.start.dateTime ?? e.start.date,
  end: e.end.dateTime ?? e.end.date,
  location: e.location,
  description: e.description?.slice(0, 1000),
  organizer: e.organizer?.email,
  attendees: e.attendees?.map((a) => `${a.email} (${a.responseStatus ?? 'unknown'})`),
  status: e.status,
  link: e.htmlLink
})

/** All-day events use `date`, timed events use `dateTime`. */
const toEventTime = (value: string, timeZone?: string): EventTime =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) ? { date: value } : { dateTime: value, timeZone }

const calendarArg = z
  .string()
  .optional()
  .describe('Calendar id from calendar_list_calendars. Omit for the account\'s calendar chosen in the hub, otherwise the main one.')
/** The calendar given, else the account's default calendar from its settings, else the main one. */
const calendar = (given: string | undefined, api: ApiClient): string => {
  const only = api.settings?.calendarId
  if (only && given && given !== only) throw new Error(`This Calendar account is limited to "${api.settings?.calendarIdName}" (id ${only}).`)
  return only || given || 'primary'
}

export const calendarService: ServiceDefinition = {
  id: 'google-calendar',
  name: 'Google Calendar',
  publisher: 'Google',
  description: 'Read calendars and events, create new events.',
  auth: { type: 'oauth', provider: 'google', scopes: ['https://www.googleapis.com/auth/calendar'] },
  settings: [
    {
      def: {
        key: 'calendarId',
        label: 'Calendar',
        description: 'Limit Claude to one calendar. Without one, Claude can use all calendars (new events go to the main one).',
        kind: 'choice',
        emptyLabel: 'All calendars'
      },
      async options(api) {
        const res = await api.json<{ items: { id: string; summary: string; primary?: boolean; accessRole: string }[] }>(
          `${API}/users/me/calendarList`
        )
        return res.items.map((c) => ({ id: c.id, label: `${c.summary}${c.primary ? ' (main)' : ''}${c.accessRole === 'reader' || c.accessRole === 'freeBusyReader' ? ' · read only' : ''}` }))
      }
    }
  ],
  tools: [
    defineTool({
      name: 'calendar_list_calendars',
      title: 'List calendars',
      description: 'List the calendars available in a Google Calendar account.',
      input: {},
      readOnly: true,
      async run(_args, api) {
        const res = await api.json<{ items: Record<string, unknown>[] }>(`${API}/users/me/calendarList`)
        const only = api.settings?.calendarId
        return res.items.filter((c) => !only || c.id === only).map((c) => ({
          id: c.id,
          name: c.summary,
          primary: c.primary ?? false,
          accessRole: c.accessRole,
          timeZone: c.timeZone
        }))
      }
    }),
    defineTool({
      name: 'calendar_list_events',
      title: 'List events',
      description:
        'List events in a calendar between two times, ordered by start time. Defaults to upcoming events from now.',
      input: {
        calendarId: calendarArg,
        timeMin: z.string().optional().describe('RFC 3339 lower bound, e.g. 2026-11-15T00:00:00Z. Defaults to now.'),
        timeMax: z.string().optional().describe('RFC 3339 upper bound.'),
        query: z.string().optional().describe('Free-text search within event fields.'),
        maxResults: z.number().int().min(1).max(250).default(25)
      },
      readOnly: true,
      async run(args, api) {
        const params = new URLSearchParams({
          singleEvents: 'true',
          orderBy: 'startTime',
          maxResults: String(args.maxResults),
          timeMin: args.timeMin ?? new Date().toISOString()
        })
        if (args.timeMax) params.set('timeMax', args.timeMax)
        if (args.query) params.set('q', args.query)
        const res = await api.json<{ items: CalendarEvent[]; timeZone: string }>(
          `${API}/calendars/${encodeURIComponent(calendar(args.calendarId, api))}/events?${params}`
        )
        return { timeZone: res.timeZone, events: res.items.map(summarize) }
      }
    }),
    defineTool({
      name: 'calendar_create_event',
      title: 'Create event',
      description:
        'Create a calendar event. Use YYYY-MM-DD for all-day events (end date is exclusive) or RFC 3339 date-times for timed events.',
      input: {
        calendarId: calendarArg,
        summary: z.string().describe('Event title.'),
        start: z.string().describe('Start: YYYY-MM-DD or RFC 3339 date-time.'),
        end: z.string().describe('End: YYYY-MM-DD or RFC 3339 date-time.'),
        timeZone: z.string().optional().describe('IANA time zone, e.g. Europe/Berlin, for date-times without offset.'),
        description: z.string().optional(),
        location: z.string().optional(),
        attendees: z.array(z.string()).optional().describe('Attendee email addresses. They receive no invitation email.')
      },
      readOnly: false,
      async run(args, api) {
        const event = await api.json<CalendarEvent>(
          `${API}/calendars/${encodeURIComponent(calendar(args.calendarId, api))}/events`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              summary: args.summary,
              description: args.description,
              location: args.location,
              start: toEventTime(args.start, args.timeZone),
              end: toEventTime(args.end, args.timeZone),
              attendees: args.attendees?.map((email) => ({ email }))
            })
          }
        )
        return summarize(event)
      }
    })
  ]
}
