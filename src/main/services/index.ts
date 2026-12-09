import { calendarService } from './calendar'
import { driveService } from './drive'
import { folderService } from './folder'
import { sheetsService } from './sheets'
import { tasksService } from './tasks'
import type { ServiceDefinition } from './types'

// Register new built-in services here.
const services: ServiceDefinition[] = [calendarService, tasksService, sheetsService, driveService, folderService]

export function listServices(): ServiceDefinition[] {
  return services
}

export function findService(id: string): ServiceDefinition | undefined {
  return services.find((s) => s.id === id)
}
