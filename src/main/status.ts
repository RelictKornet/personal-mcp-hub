import { EventEmitter } from 'node:events'

/** Emits `changed` whenever accounts or their connection errors change. */
export const hubEvents = new EventEmitter()

const errors = new Map<string, string>()

export function accountError(accountId: string): string | undefined {
  return errors.get(accountId)
}

export function setAccountError(accountId: string, message: string | undefined): void {
  if (errors.get(accountId) === message) return
  if (message) errors.set(accountId, message)
  else errors.delete(accountId)
  hubEvents.emit('changed')
}
