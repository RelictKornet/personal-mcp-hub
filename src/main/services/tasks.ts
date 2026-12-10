import { z } from 'zod'
import { defineTool, type ApiClient, type ServiceDefinition } from './types'

const API = 'https://tasks.googleapis.com/tasks/v1'

interface Task {
  id: string
  title?: string
  notes?: string
  status: 'needsAction' | 'completed'
  due?: string
  completed?: string
  parent?: string
  webViewLink?: string
}

const summarize = (t: Task) => ({
  id: t.id,
  title: t.title ?? '(no title)',
  notes: t.notes,
  done: t.status === 'completed',
  // Google Tasks only stores the date part of the due time.
  due: t.due?.slice(0, 10),
  completedAt: t.completed,
  parentId: t.parent,
  link: t.webViewLink
})

const listId = z
  .string()
  .optional()
  .describe('Task list id from tasks_list_tasklists. Omit for the account\'s list chosen in the hub, otherwise the main list.')
/** The list given, else the account's default list from its settings, else the main list. */
const list = (given: string | undefined, api: ApiClient): string => {
  const only = api.settings?.tasklist
  if (only && given && given !== only) throw new Error(`This Tasks account is limited to the list "${api.settings?.tasklistName}" (id ${only}).`)
  return only || given || '@default'
}
const toDue = (date: string): string => `${date.slice(0, 10)}T00:00:00.000Z`
const taskUrl = (list: string, task: string): string =>
  `${API}/lists/${encodeURIComponent(list)}/tasks/${encodeURIComponent(task)}`

export const tasksService: ServiceDefinition = {
  id: 'google-tasks',
  name: 'Google Tasks',
  publisher: 'Google',
  description: 'Read, create, complete, edit, move and delete tasks, and manage task lists.',
  auth: { type: 'oauth', provider: 'google', scopes: ['https://www.googleapis.com/auth/tasks'] },
  settings: [
    {
      def: {
        key: 'tasklist',
        label: 'Task list',
        description: 'Limit Claude to one list. Without one, Claude can use all lists (new tasks go to the main list).',
        kind: 'choice',
        emptyLabel: 'All lists'
      },
      async options(api) {
        const res = await api.json<{ items?: { id: string; title: string }[] }>(`${API}/users/@me/lists?maxResults=100`)
        return (res.items ?? []).map((l) => ({ id: l.id, label: l.title }))
      }
    }
  ],
  tools: [
    defineTool({
      name: 'tasks_list_tasklists',
      title: 'List task lists',
      description: 'List all task lists of a Google Tasks account.',
      input: {},
      readOnly: true,
      async run(_args, api) {
        const res = await api.json<{ items?: { id: string; title: string; updated: string }[] }>(
          `${API}/users/@me/lists?maxResults=100`
        )
        const only = api.settings?.tasklist
        return (res.items ?? []).filter((l) => !only || l.id === only).map((l) => ({ id: l.id, title: l.title, updated: l.updated }))
      }
    }),
    defineTool({
      name: 'tasks_list_tasks',
      title: 'List tasks',
      description: 'List tasks in a task list. Open tasks only unless includeCompleted is true.',
      input: {
        tasklist: listId,
        includeCompleted: z.boolean().default(false),
        dueFrom: z.string().optional().describe('Only tasks due on or after this date, YYYY-MM-DD.'),
        dueTo: z.string().optional().describe('Only tasks due on or before this date, YYYY-MM-DD.'),
        maxResults: z.number().int().min(1).max(100).default(100)
      },
      readOnly: true,
      async run(args, api) {
        const params = new URLSearchParams({
          maxResults: String(args.maxResults),
          showCompleted: String(args.includeCompleted),
          showHidden: String(args.includeCompleted)
        })
        if (args.dueFrom) params.set('dueMin', toDue(args.dueFrom))
        if (args.dueTo) params.set('dueMax', `${args.dueTo.slice(0, 10)}T23:59:59.999Z`)
        const res = await api.json<{ items?: Task[] }>(`${API}/lists/${encodeURIComponent(list(args.tasklist, api))}/tasks?${params}`)
        return (res.items ?? []).map(summarize)
      }
    }),
    defineTool({
      name: 'tasks_create_task',
      title: 'Create task',
      description: 'Add a task to a task list, optionally as a subtask of another task.',
      input: {
        tasklist: listId,
        title: z.string(),
        notes: z.string().optional(),
        due: z.string().optional().describe('Due date, YYYY-MM-DD.'),
        parentId: z.string().optional().describe('Create the task as a subtask of this task.')
      },
      readOnly: false,
      async run(args, api) {
        const params = args.parentId ? `?parent=${encodeURIComponent(args.parentId)}` : ''
        const task = await api.json<Task>(`${API}/lists/${encodeURIComponent(list(args.tasklist, api))}/tasks${params}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: args.title, notes: args.notes, due: args.due ? toDue(args.due) : undefined })
        })
        return summarize(task)
      }
    }),
    defineTool({
      name: 'tasks_update_task',
      title: 'Update task',
      description: 'Change a task: title, notes, due date, or mark it done / not done. Only given fields change.',
      input: {
        tasklist: listId,
        taskId: z.string(),
        title: z.string().optional(),
        notes: z.string().optional(),
        due: z.string().optional().describe('New due date YYYY-MM-DD, or an empty string to remove it.'),
        done: z.boolean().optional()
      },
      readOnly: false,
      async run(args, api) {
        const patch: Record<string, unknown> = {}
        if (args.title !== undefined) patch.title = args.title
        if (args.notes !== undefined) patch.notes = args.notes
        if (args.due !== undefined) patch.due = args.due ? toDue(args.due) : null
        if (args.done !== undefined) {
          patch.status = args.done ? 'completed' : 'needsAction'
          // Reopening a task requires clearing its completion time.
          if (!args.done) patch.completed = null
        }
        const task = await api.json<Task>(taskUrl(list(args.tasklist, api), args.taskId), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch)
        })
        return summarize(task)
      }
    }),
    defineTool({
      name: 'tasks_delete_task',
      title: 'Delete task',
      description: 'Delete a task permanently.',
      input: { tasklist: listId, taskId: z.string() },
      readOnly: false,
      sensitive: true,
      async run(args, api) {
        await api.text(taskUrl(list(args.tasklist, api), args.taskId), { method: 'DELETE' })
        return { deleted: args.taskId }
      }
    }),
    defineTool({
      name: 'tasks_move_task',
      title: 'Move task',
      description: 'Move a task: make it a subtask of another task, change its position, or move it to another list.',
      input: {
        tasklist: listId,
        taskId: z.string(),
        parentId: z.string().optional().describe('New parent task; omit to make it a top-level task.'),
        afterTaskId: z.string().optional().describe('Put it right after this task; omit to put it first.'),
        toTasklist: z.string().optional().describe('Move it to this task list.')
      },
      readOnly: false,
      async run(args, api) {
        const from = list(args.tasklist, api)
        const params = new URLSearchParams()
        if (args.parentId) params.set('parent', args.parentId)
        if (args.afterTaskId) params.set('previous', args.afterTaskId)
        if (args.toTasklist && args.toTasklist !== from) params.set('destinationTasklist', list(args.toTasklist, api))
        const task = await api.json<Task>(`${taskUrl(from, args.taskId)}/move?${params}`, { method: 'POST' })
        return summarize(task)
      }
    }),
    defineTool({
      name: 'tasks_create_tasklist',
      title: 'Create task list',
      description: 'Create a new task list.',
      input: { title: z.string().min(1) },
      readOnly: false,
      async run(args, api) {
        if (api.settings?.tasklist) throw new Error(`This Tasks account is limited to the list "${api.settings.tasklistName}"; it cannot create lists.`)
        const res = await api.json<{ id: string; title: string }>(`${API}/users/@me/lists`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: args.title })
        })
        return { id: res.id, title: res.title }
      }
    }),
    defineTool({
      name: 'tasks_rename_tasklist',
      title: 'Rename task list',
      description: 'Rename a task list.',
      input: { tasklist: z.string(), title: z.string().min(1) },
      readOnly: false,
      async run(args, api) {
        const res = await api.json<{ id: string; title: string }>(`${API}/users/@me/lists/${encodeURIComponent(list(args.tasklist, api))}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: args.title })
        })
        return { id: res.id, title: res.title }
      }
    }),
    defineTool({
      name: 'tasks_clear_completed',
      title: 'Clear completed tasks',
      description: 'Hide all completed tasks of a list for good (they no longer show in Google Tasks).',
      input: { tasklist: listId },
      readOnly: false,
      sensitive: true,
      async run(args, api) {
        const id = list(args.tasklist, api)
        await api.text(`${API}/lists/${encodeURIComponent(id)}/clear`, { method: 'POST' })
        return { cleared: id }
      }
    }),
    defineTool({
      name: 'tasks_delete_tasklist',
      title: 'Delete task list',
      description: 'Delete a task list with all its tasks.',
      input: { tasklist: z.string() },
      readOnly: false,
      sensitive: true,
      async run(args, api) {
        const id = list(args.tasklist, api)
        await api.text(`${API}/users/@me/lists/${encodeURIComponent(id)}`, { method: 'DELETE' })
        return { deleted: id }
      }
    })
  ]
}
