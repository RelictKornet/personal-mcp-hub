import type { MailAgentStatus } from '@shared/types'

/** Strips Electron's "Error invoking remote method 'x': Error:" prefix. */
export function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '')
}

export function timeAgo(timestamp: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000))
  if (seconds < 60) return 'just now'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} h ago`
  return `${Math.round(hours / 24)} d ago`
}

/** Turns one thing the email agent may use on or off. */
export function toggleMailDestination(agent: MailAgentStatus, id: string): Promise<void> {
  const selected = agent.destinations.filter((d) => d.selected).map((d) => d.id)
  return window.hub.updateMailAgent({ destinations: selected.includes(id) ? selected.filter((s) => s !== id) : [...selected, id] })
}
