import { contextBridge, ipcRenderer } from 'electron'
import type { HubApi, HubState } from '@shared/types'

const api: HubApi = {
  getState: () => ipcRenderer.invoke('get-state'),
  onStateChanged: (listener) => {
    const handler = (_event: unknown, state: HubState): void => listener(state)
    ipcRenderer.on('state-changed', handler)
    return () => ipcRenderer.removeListener('state-changed', handler)
  },
  onOpenRun: (listener) => {
    const handler = (_event: unknown, id: number): void => listener(id)
    ipcRenderer.on('open-run', handler)
    return () => ipcRenderer.removeListener('open-run', handler)
  },
  searchCatalog: (query) => ipcRenderer.invoke('search-catalog', query),
  addAccount: (target, alias, values, placement) => ipcRenderer.invoke('add-account', target, alias, values, placement),
  chooseFolder: (allowFiles) => ipcRenderer.invoke('choose-folder', allowFiles),
  resolveSettingItem: (id, key, linkOrId) => ipcRenderer.invoke('resolve-setting-item', id, key, linkOrId),
  createEntity: (name) => ipcRenderer.invoke('create-entity', name),
  renameEntity: (id, name) => ipcRenderer.invoke('rename-entity', id, name),
  deleteEntity: (id) => ipcRenderer.invoke('delete-entity', id),
  moveAccount: (id, placement) => ipcRenderer.invoke('move-account', id, placement),
  updateAccountSettings: (id, changes) => ipcRenderer.invoke('update-account-settings', id, changes),
  listAccountTools: (id) => ipcRenderer.invoke('list-account-tools', id),
  settingOptions: (id, key, parentId) => ipcRenderer.invoke('setting-options', id, key, parentId),
  cancelAuthorization: () => ipcRenderer.invoke('cancel-authorization'),
  reconnectAccount: (accountId) => ipcRenderer.invoke('reconnect-account', accountId),
  renameAccount: (accountId, alias) => ipcRenderer.invoke('rename-account', accountId, alias),
  removeAccount: (accountId) => ipcRenderer.invoke('remove-account', accountId),
  setProviderCredentials: (providerId, clientId, clientSecret) =>
    ipcRenderer.invoke('set-provider-credentials', providerId, clientId, clientSecret),
  registerWithClaude: () => ipcRenderer.invoke('register-with-claude'),
  copyText: (text) => ipcRenderer.invoke('copy-text', text),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  updateMailAgent: (changes) => ipcRenderer.invoke('update-mail-agent', changes),
  chooseFilesFolder: () => ipcRenderer.invoke('choose-files-folder'),
  showFilesFolder: () => ipcRenderer.invoke('show-files-folder'),
  installMailScript: () => ipcRenderer.invoke('install-mail-script'),
  processSelectedEmail: () => ipcRenderer.invoke('process-selected-email'),
  scanUnreadEmails: () => ipcRenderer.invoke('scan-unread-emails'),
  exportSetup: (password) => ipcRenderer.invoke('export-setup', password),
  importSetup: (password) => ipcRenderer.invoke('import-setup', password),
  retryFailedMailRuns: () => ipcRenderer.invoke('retry-failed-mail-runs'),
  retryMailRun: (id: number) => ipcRenderer.invoke('retry-mail-run', id),
  setClaudeToken: (token: string) => ipcRenderer.invoke('set-claude-token', token),
  searchMailRuns: (query, page, pageSize) => ipcRenderer.invoke('search-mail-runs', query, page, pageSize),
  getMailRun: (id) => ipcRenderer.invoke('get-mail-run', id),
  sendMailChat: (id, text) => ipcRenderer.invoke('send-mail-chat', id, text)
}

contextBridge.exposeInMainWorld('hub', api)
