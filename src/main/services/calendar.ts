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
  attendees?: { email: string; responseStatus?: string; self?: boolean }[]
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

const eventUrl = (calendarId: string, eventId: string): string =>
  `${API}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`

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
  description: 'Read, create, change and delete calendar events; respond to invitations; manage calendars.',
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
    }),
    defineTool({
      name: 'calendar_get_event',
      title: 'Get event',
      description: 'Read one event with all its details.',
      input: { calendarId: calendarArg, eventId: z.string().describe('Event id from calendar_list_events.') },
      readOnly: true,
      async run(args, api) {
        return summarize(await api.json<CalendarEvent>(eventUrl(calendar(args.calendarId, api), args.eventId)))
      }
    }),
    defineTool({
      name: 'calendar_find_free_time',
      title: 'Find busy times',
      description: 'Show when calendars are busy between two times (free/busy), to find a free slot.',
      input: {
        timeMin: z.string().describe('RFC 3339 start, e.g. 2026-12-14T08:00:00+01:00.'),
        timeMax: z.string().describe('RFC 3339 end.'),
        calendarIds: z.array(z.string()).optional().describe('Calendars to check; the account\'s calendar (or the main one) if omitted.'),
        timeZone: z.string().optional()
      },
      readOnly: true,
      async run(args, api) {
        const ids = (args.calendarIds?.length ? args.calendarIds : [undefined]).map((id) => calendar(id, api))
        return api.json(`${API}/freeBusy`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ timeMin: args.timeMin, timeMax: args.timeMax, timeZone: args.timeZone, items: ids.map((id) => ({ id })) })
        })
      }
    }),
    defineTool({
      name: 'calendar_update_event',
      title: 'Change event',
      description: 'Change an event: title, time, description, location or attendees. Only given fields change. Attendees get no email unless notifyAttendees is true.',
      input: {
        calendarId: calendarArg,
        eventId: z.string(),
        summary: z.string().optional(),
        start: z.string().optional().describe('New start: YYYY-MM-DD or RFC 3339 date-time.'),
        end: z.string().optional().describe('New end: YYYY-MM-DD or RFC 3339 date-time.'),
        timeZone: z.string().optional(),
        description: z.string().optional(),
        location: z.string().optional(),
        attendees: z.array(z.string()).optional().describe('The full new list of attendee emails.'),
        notifyAttendees: z.boolean().default(false)
      },
      readOnly: false,
      async run(args, api) {
        const patch: Record<string, unknown> = {}
        if (args.summary !== undefined) patch.summary = args.summary
        if (args.description !== undefined) patch.description = args.description
        if (args.location !== undefined) patch.location = args.location
        if (args.start) patch.start = toEventTime(args.start, args.timeZone)
        if (args.end) patch.end = toEventTime(args.end, args.timeZone)
        if (args.attendees) patch.attendees = args.attendees.map((email) => ({ email }))
        const event = await api.json<CalendarEvent>(`${eventUrl(calendar(args.calendarId, api), args.eventId)}?sendUpdates=${args.notifyAttendees ? 'all' : 'none'}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch)
        })
        return summarize(event)
      }
    }),
    defineTool({
      name: 'calendar_move_event',
      title: 'Move event to another calendar',
      description: 'Move an event from one calendar to another of the same account.',
      input: { calendarId: calendarArg, eventId: z.string(), toCalendarId: z.string().describe('Calendar id to move it to.') },
      readOnly: false,
      async run(args, api) {
        if (api.settings?.calendarId) throw new Error(`This Calendar account is limited to "${api.settings.calendarIdName}"; events cannot leave it.`)
        const event = await api.json<CalendarEvent>(
          `${eventUrl(calendar(args.calendarId, api), args.eventId)}/move?destination=${encodeURIComponent(args.toCalendarId)}`,
          { method: 'POST' }
        )
        return summarize(event)
      }
    }),
    defineTool({
      name: 'calendar_respond_to_event',
      title: 'Respond to invitation',
      description: 'Accept, decline or tentatively accept an event you are invited to. The organizer is told.',
      input: { calendarId: calendarArg, eventId: z.string(), response: z.enum(['accepted', 'declined', 'tentative']) },
      readOnly: false,
      async run(args, api) {
        const url = eventUrl(calendar(args.calendarId, api), args.eventId)
        const event = await api.json<CalendarEvent>(url)
        const attendees = event.attendees ?? []
        const me = attendees.find((a) => a.self)
        if (!me) throw new Error('You are not on the guest list of this event, so there is nothing to respond to.')
        me.responseStatus = args.response
        const updated = await api.json<CalendarEvent>(`${url}?sendUpdates=all`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ attendees })
        })
        return summarize(updated)
      }
    }),
    defineTool({
      name: 'calendar_create_calendar',
      title: 'Create calendar',
      description: 'Create a new secondary calendar in the account.',
      input: { name: z.string().min(1), timeZone: z.string().optional().describe('IANA time zone, e.g. Europe/Berlin.') },
      readOnly: false,
      async run(args, api) {
        if (api.settings?.calendarId) throw new Error(`This Calendar account is limited to "${api.settings.calendarIdName}"; it cannot create calendars.`)
        return api.json(`${API}/calendars`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ summary: args.name, timeZone: args.timeZone })
        })
      }
    }),
    defineTool({
      name: 'calendar_delete_event',
      title: 'Delete event',
      description: 'Delete an event. Attendees get a cancellation email only if notifyAttendees is true.',
      input: { calendarId: calendarArg, eventId: z.string(), notifyAttendees: z.boolean().default(false) },
      readOnly: false,
      sensitive: true,
      async run(args, api) {
        await api.text(`${eventUrl(calendar(args.calendarId, api), args.eventId)}?sendUpdates=${args.notifyAttendees ? 'all' : 'none'}`, { method: 'DELETE' })
        return { deleted: args.eventId }
      }
    }),
    defineTool({
      name: 'calendar_delete_calendar',
      title: 'Delete calendar',
      description: 'Delete a secondary calendar with all its events. The main calendar cannot be deleted.',
      input: { calendarId: z.string() },
      readOnly: false,
      sensitive: true,
      async run(args, api) {
        const id = calendar(args.calendarId, api)
        if (id === 'primary') throw new Error('The main calendar cannot be deleted.')
        await api.text(`${API}/calendars/${encodeURIComponent(id)}`, { method: 'DELETE' })
        return { deleted: id }
      }
    }),
    defineTool({
      name: 'calendar_share_calendar',
      title: 'Share calendar',
      description: 'Give a person access to a calendar: see free/busy, see all details, or make changes.',
      input: {
        calendarId: calendarArg,
        email: z.string().describe('Email of the person to share with.'),
        role: z.enum(['freeBusyReader', 'reader', 'writer']).default('reader')
      },
      readOnly: false,
      sensitive: true,
      async run(args, api) {
        return api.json(`${API}/calendars/${encodeURIComponent(calendar(args.calendarId, api))}/acl?sendNotifications=true`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ role: args.role, scope: { type: 'user', value: args.email } })
        })
      }
    })
  ]
}
