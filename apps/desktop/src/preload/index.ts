import { contextBridge, ipcRenderer, webUtils } from 'electron'
import {
  CLIPBOARD_HAS_FILES,
  CLOSE_LAYER_RESPONSE,
  type DesktopBridge,
  EVENT,
  type Event,
  REQUEST,
  type Request,
  START_FILE_DRAG,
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
import { createRemoteHostsBridge } from './remote-hosts.ts'
import { createUsageBridge } from './usage.ts'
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
  settings: () => ask({ method: 'settings' }),
  terminal: (action) => ask({ method: 'terminal', action }),
  saveModel: (input) => ask({ method: 'saveModel', input }),
  savePreferences: (input) => ask({ method: 'savePreferences', input }),
  listDrivers: () => ask({ method: 'listDrivers' }),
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
  loadExternalImage: (url) => ask({ method: 'loadExternalImage', url }),
  readOutputImage: (input) => ask({ method: 'readOutputImage', input }),
  openMessageLink: (url) => ask({ method: 'openMessageLink', url }),
  copyMessageCode: (text) => ask({ method: 'copyMessageCode', text }),
  saveMessageTableCsv: (input) => ask({ method: 'saveMessageTableCsv', input }),
  showContextMenu: (items) => ask({ method: 'showContextMenu', items }),
  revealPath: (path) => ask({ method: 'revealPath', path }),
  startFileDrag: (filePath) => {
    ipcRenderer.send(START_FILE_DRAG, filePath)
  },
  databaseSize: () => ask({ method: 'databaseSize' }),
  openFolderInApp: (path, target) =>
    ask({ method: 'openFolderInApp', path, target }),
  getTerminalProfile: () => ask({ method: 'getTerminalProfile' }),
  getTerminalBundledFonts: (appId) =>
    ask({ method: 'getTerminalBundledFonts', appId }),
  herdr: createHerdrBridge(),
  projects: createProjectsBridge(),
  modelsConfig: createModelsConfigBridge(),
  mobileBridge: createMobileBridge(),
  remoteHosts: createRemoteHostsBridge(),
  workspaceInspector: createWorkspaceInspectorBridge(),
  artifacts: createArtifactsBridge(),
  intelligentUi: createIntelligentUiBridge(),
  openArtifacts: createOpenArtifactsBridge(),
  mcpApps: createMcpAppsBridge(),
  integrations: createIntegrationsBridge(),
  usage: createUsageBridge(),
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
