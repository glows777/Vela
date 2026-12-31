import { ipcRenderer } from 'electron'
import {
  ARTIFACTS_REQUEST,
  type ArtifactBridge,
  type ArtifactRequest,
} from '../shared/artifacts.ts'
import { createContractMethodProxy } from './contract-proxy.ts'

const ask = <TResult = unknown>(request: ArtifactRequest): Promise<TResult> =>
  ipcRenderer.invoke(ARTIFACTS_REQUEST, request) as Promise<TResult>

export function createArtifactsBridge(): ArtifactBridge {
  return createContractMethodProxy<ArtifactBridge, ArtifactRequest>(ask, {
    register: ['input'],
    update: ['input'],
    setNetwork: ['token', 'allowNetwork'],
    revoke: ['token'],
    revokeScope: ['scope'],
    list: ['scope'],
    openPopout: ['token', 'title'],
    openPopoutUrl: ['input'],
    openMcpAppPopout: ['input'],
    openInBrowser: ['token'],
    readText: ['token'],
    saveFile: ['input'],
    copyImage: ['input'],
  })
}
