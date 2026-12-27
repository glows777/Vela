import { contextBridge, ipcRenderer, webUtils } from 'electron'
import {
  CLIPBOARD_HAS_FILES,
  CLOSE_LAYER_RESPONSE,
  type DesktopBridge,
  EVENT,
  type Event,
  REQUEST,
  type Request,
} from '../shared/bridge.ts'

import { SNAPSHOT, UPDATE } from '../shared/update.ts'
import { createArtifactsBridge } from './artifacts.ts'
import { createHerdrBridge } from './herdr.ts'
import { createIntegrationsBridge } from './integrations.ts'
import { createIntelligentUiBridge } from './intelligent-ui.ts'
import { createMcpAppsBridge } from './mcp-apps.ts'
import { createMobileBridge } from './mobile-bridge.ts'
import { createModelsConfigBridge } from './models-config.ts'
import { createOpenArtifactsBridge } from './open-artifacts.ts'
import { createProjectsBridge } from './projects.ts'
import { createWorkspaceInspectorBridge } from './workspace-inspector.ts'

const ask = <T>(request: Request) =>
  ipcRenderer.invoke(REQUEST, request) as Promise<T>

const api: DesktopBridge = {
  update: (action) => ipcRenderer.invoke(UPDATE, action),
  restoreUpdate: () => ipcRenderer.invoke(SNAPSHOT),
  onUpdate(listener) {
    const notify = (
      _event: Electron.IpcRendererEvent,
      ...args: Parameters<typeof listener>
    ) => listener(...args)
    ipcRenderer.on(UPDATE, notify)
    return () => {
      ipcRenderer.off(UPDATE, notify)
    }
  },
  onUpdateSnapshot(save) {
    const snapshot = () => {
      try {
        ipcRenderer.send(SNAPSHOT, { drafts: save() })
      } catch {
        ipcRenderer.send(SNAPSHOT, { blocked: true })
      }
    }
    ipcRenderer.on(SNAPSHOT, snapshot)
    return () => {
      ipcRenderer.off(SNAPSHOT, snapshot)
    }
  },
  branchInfo: (sessionId) => ask({ method: 'branchInfo', sessionId }),
  forkPreview: (sessionId) => ask({ method: 'forkPreview', sessionId }),
  branchAction: (sessionId, action) =>
    ask({ method: 'branchAction', sessionId, action }),
  channels: () => ask({ method: 'channels' }),
  settings: () => ask({ method: 'settings' }),
  terminal: (action) => ask({ method: 'terminal', action }),
  saveModel: (input) => ask({ method: 'saveModel', input }),
  saveLark: (input) => ask({ method: 'saveLark', input }),
  savePreferences: (input) => ask({ method: 'savePreferences', input }),
  pinWorkspace: (cwd) => ask({ method: 'pinWorkspace', cwd }),
  sessions: (channel, chatId) => ask({ method: 'sessions', channel, chatId }),
  createSession: (input) => ask({ method: 'createSession', input }),
  renameSession: (input) => ask({ method: 'renameSession', input }),
  deleteSession: (input) => ask({ method: 'deleteSession', input }),
  sessionDiff: (sessionId, options) =>
    ask({ method: 'sessionDiff', sessionId, options }),
  previewWorktree: (sessionId) => ask({ method: 'previewWorktree', sessionId }),
  setSessionArchived: (input) => ask({ method: 'setSessionArchived', input }),
  ensureProjectHub: (input) => ask({ method: 'ensureProjectHub', input }),
  mainSessionPreflight: (sessionId) =>
    ask({ method: 'mainSessionPreflight', sessionId }),
  restartMainSession: (sessionId, expectedFingerprint) =>
    ask({ method: 'restartMainSession', sessionId, expectedFingerprint }),
  listPreviousMainConversations: (sessionId) =>
    ask({ method: 'listPreviousMainConversations', sessionId }),
  readPreviousMainConversation: (input) =>
    ask({ method: 'readPreviousMainConversation', input }),
  connection: (channel) => ask({ method: 'connection', channel }),
  submit: (channel, message) => ask({ method: 'submit', channel, message }),
  stop: (channel, target, runId) =>
    ask({ method: 'stop', channel, target, runId }),
  discoverLarkGroup: () => ask({ method: 'discoverLarkGroup' }),
  confirmLarkGroup: () => ask({ method: 'confirmLarkGroup' }),
  cancelLarkSetup: () => ask({ method: 'cancelLarkSetup' }),
  legacyProjects: () => ask({ method: 'projects' }),
  openProject: (input) => ask({ method: 'openProject', input }),
  removeProject: (input) => ask({ method: 'removeProject', input }),
  chooseFolder: () => ask({ method: 'chooseFolder' }),
  chooseFiles: () => ask({ method: 'chooseFiles' }),
  hasClipboardFiles: () => ipcRenderer.sendSync(CLIPBOARD_HAS_FILES) === true,
  readClipboardFiles: () => ask({ method: 'readClipboardFiles' }),
  respondCloseLayer: (requestId, handled) => {
    ipcRenderer.send(CLOSE_LAYER_RESPONSE, { requestId, handled })
  },
  getDroppedFilePath: (file) => {
    try {
      const resolved = webUtils.getPathForFile(file)
      return resolved || undefined
    } catch {
      return undefined
    }
  },
  workspaceActivity: (input) => ask({ method: 'workspaceActivity', input }),
  searchMessages: (input) => ask({ method: 'searchMessages', input }),
  openMessage: (input) => ask({ method: 'openMessage', input }),
  messages: (input) => ask({ method: 'messages', input }),
  readUserImage: (input) => ask({ method: 'readImage', input }),
  readOutputImage: (input) => ask({ method: 'readImage', input }),
  readWorkspaceImage: (input) => ask({ method: 'readImage', input }),
  loadExternalImage: (url) => ask({ method: 'loadExternalImage', url }),
  openLarkChat: (chatId) => ask({ method: 'openLarkChat', chatId }),
  openMessageLink: (url) => ask({ method: 'openMessageLink', url }),
  copyMessageCode: (text) => ask({ method: 'copyMessageCode', text }),
  saveMessageTableCsv: (input) => ask({ method: 'saveMessageTableCsv', input }),
  showContextMenu: (items) => ask({ method: 'showContextMenu', items }),
  listRoutines: (channel, chatId) =>
    ask({ method: 'listRoutines', channel, chatId }),
  createRoutine: (channel, target, input) =>
    ask({ method: 'createRoutine', channel, target, input }),
  editRoutine: (channel, chatId, id, input) =>
    ask({ method: 'editRoutine', channel, chatId, id, input }),
  cancelRoutine: (channel, chatId, id) =>
    ask({ method: 'cancelRoutine', channel, chatId, id }),
  listMemory: (projectId) => ask({ method: 'listMemory', projectId }),
  getMemory: (filename, projectId) =>
    ask({ method: 'getMemory', filename, projectId }),
  saveMemory: (entry, options) => ask({ method: 'saveMemory', entry, options }),
  deleteMemory: (filename, projectId) =>
    ask({ method: 'deleteMemory', filename, projectId }),
  lintMemory: (projectId) => ask({ method: 'lintMemory', projectId }),
  listEnvironments: () => ask({ method: 'listEnvironments' }),
  saveEnvironment: (name, definition, options) =>
    ask({ method: 'saveEnvironment', name, definition, options }),
  deleteEnvironment: (name) => ask({ method: 'deleteEnvironment', name }),
  restartEnvironment: (name, options) =>
    ask({ method: 'restartEnvironment', name, options }),
  hostCatalog: () => ask({ method: 'hostCatalog' }),
  getProjectInstructions: (projectId) =>
    ask({ method: 'getProjectInstructions', projectId }),
  saveProjectInstructions: (projectId, content) =>
    ask({ method: 'saveProjectInstructions', projectId, content }),
  getProjectUsage: (projectId) => ask({ method: 'getProjectUsage', projectId }),
  updateProject: (projectId, patch) =>
    ask({ method: 'updateProject', projectId, patch }),
  inspectSession: (sessionId) => ask({ method: 'inspectSession', sessionId }),
  compactSession: (sessionId, instructions) =>
    ask({ method: 'compactSession', sessionId, instructions }),
  listDrivers: () => ask({ method: 'listDrivers' }),
  driverModels: (driver, sessionId, refresh) =>
    ask({ method: 'driverModels', driver, sessionId, refresh }),
  applySessionEngine: (sessionId, choice, handoff) =>
    ask({ method: 'applySessionEngine', sessionId, choice, handoff }),
  setSessionModel: (sessionId, modelRef) =>
    ask({ method: 'setSessionModel', sessionId, modelRef }),
  setSessionThinkingLevel: (sessionId, level) =>
    ask({ method: 'setSessionThinkingLevel', sessionId, level }),
  runSessionCommand: (sessionId, input) =>
    ask({ method: 'runSessionCommand', sessionId, input }),
  exportSession: (sessionId, format, outputPath) =>
    ask({ method: 'exportSession', sessionId, format, outputPath }),
  cloneSession: (sessionId) => ask({ method: 'cloneSession', sessionId }),
  revealPath: (path) => ask({ method: 'revealPath', path }),
  databaseSize: () => ask({ method: 'databaseSize' }),
  restartDaemon: () => ask({ method: 'restartDaemon' }),
  openFolderInApp: (path, target) =>
    ask({ method: 'openFolderInApp', path, target }),
  getTerminalProfile: () => ask({ method: 'getTerminalProfile' }),
  getTerminalBundledFonts: (appId) =>
    ask({ method: 'getTerminalBundledFonts', appId }),
  listApprovals: (sessionId) => ask({ method: 'listApprovals', sessionId }),
  resolveApproval: (input) => ask({ method: 'resolveApproval', input }),
  trayState: () => ask({ method: 'trayState' }),
  setActiveSessions: (sessionIds) =>
    ask({ method: 'setActiveSessions', sessionIds }),
  herdr: createHerdrBridge(),
  projects: createProjectsBridge(),
  modelsConfig: createModelsConfigBridge(),
  mobileBridge: createMobileBridge(),
  workspaceInspector: createWorkspaceInspectorBridge(),
  artifacts: createArtifactsBridge(),
  intelligentUi: createIntelligentUiBridge(),
  openArtifacts: createOpenArtifactsBridge(),
  mcpApps: createMcpAppsBridge(),
  integrations: createIntegrationsBridge(),
  onEvent: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, value: Event) => {
      listener(value)
    }
    ipcRenderer.on(EVENT, wrapped)
    return () => {
      ipcRenderer.off(EVENT, wrapped)
    }
  },
}

contextBridge.exposeInMainWorld('vela', api)
