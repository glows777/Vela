import { ipcRenderer } from 'electron'
import {
  ARTIFACTS_REQUEST,
  type ArtifactBridge,
  type ArtifactRequest,
} from '../shared/artifacts.ts'

const ask = <T>(request: ArtifactRequest) =>
  ipcRenderer.invoke(ARTIFACTS_REQUEST, request) as Promise<T>

export function createArtifactsBridge(): ArtifactBridge {
  return {
    register: (input) => ask({ method: 'register', input }),
    update: (input) => ask({ method: 'update', input }),
    setNetwork: (token, allowNetwork) =>
      ask({ method: 'setNetwork', token, allowNetwork }),
    revoke: (token) => ask({ method: 'revoke', token }),
    revokeScope: (scope) => ask({ method: 'revokeScope', scope }),
    list: (scope) => ask({ method: 'list', scope }),
    openPopout: (token, title) => ask({ method: 'openPopout', token, title }),
    openPopoutUrl: (input) => ask({ method: 'openPopoutUrl', input }),
    openMcpAppPopout: (input) => ask({ method: 'openMcpAppPopout', input }),
    openInBrowser: (token) => ask({ method: 'openInBrowser', token }),
    readText: (token) => ask({ method: 'readText', token }),
    saveFile: (input) => ask({ method: 'saveFile', input }),
    copyImage: (input) => ask({ method: 'copyImage', input }),
  }
}
