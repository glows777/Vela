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
import {
  createContractMethodProxy,
  createIpcEventSubscriber,
} from './contract-proxy.ts'
import { createHerdrBridge } from './herdr.ts'
import { createIntegrationsBridge } from './integrations.ts'
import { createIntelligentUiBridge } from './intelligent-ui.ts'
import { createMcpAppsBridge } from './mcp-apps.ts'
import { createMobileBridge } from './mobile-bridge.ts'
import { createModelsConfigBridge } from './models-config.ts'
import { createOpenArtifactsBridge } from './open-artifacts.ts'
import { createProjectsBridge } from './projects.ts'
import { createRemoteHostsBridge } from './remote-hosts.ts'
import { createRemoteScreenBridge } from './remote-screen.ts'
import { createUsageBridge } from './usage.ts'
import { createWorkspaceInspectorBridge } from './workspace-inspector.ts'

const ask = <TResult = unknown>(request: Request): Promise<TResult> =>
  ipcRenderer.invoke(REQUEST, request) as Promise<TResult>

type DesktopProxiedBridge = Pick<DesktopBridge, Request['method']>

const api: DesktopBridge = {
  ...createContractMethodProxy<DesktopProxiedBridge, Request>(ask, {
    settings: [],
    terminal: ['action'],
    saveModel: ['input'],
    savePreferences: ['input'],
    chooseFolder: [],
    chooseFiles: [],
    readClipboardFiles: [],
    loadExternalImage: ['url'],
    readOutputImage: ['input'],
    openMessageLink: ['url'],
    copyMessageCode: ['text'],
    saveMessageTableCsv: ['input'],
    showContextMenu: ['items'],
    revealPath: ['path'],
    databaseSize: [],
    openFolderInApp: ['path', 'target'],
    getTerminalProfile: [],
    getTerminalBundledFonts: ['appId'],
  }),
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
  hasClipboardFiles: () => ipcRenderer.sendSync(CLIPBOARD_HAS_FILES) === true,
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
  startFileDrag: (filePath) => {
    ipcRenderer.send(START_FILE_DRAG, filePath)
  },
  herdr: createHerdrBridge(),
  projects: createProjectsBridge(),
  modelsConfig: createModelsConfigBridge(),
  mobileBridge: createMobileBridge(),
  remoteHosts: createRemoteHostsBridge(),
  remoteScreen: createRemoteScreenBridge(),
  workspaceInspector: createWorkspaceInspectorBridge(),
  artifacts: createArtifactsBridge(),
  intelligentUi: createIntelligentUiBridge(),
  openArtifacts: createOpenArtifactsBridge(),
  mcpApps: createMcpAppsBridge(),
  integrations: createIntegrationsBridge(),
  usage: createUsageBridge(),
  onEvent: createIpcEventSubscriber<Event>(ipcRenderer, EVENT),
}

contextBridge.exposeInMainWorld('vela', api)
