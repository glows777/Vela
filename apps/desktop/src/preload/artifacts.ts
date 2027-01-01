import { ipcRenderer } from 'electron'
import {
  ARTIFACTS_REQUEST,
  type ArtifactBridge,
  type ArtifactRequest,
} from '../shared/artifacts.ts'
import { ARTIFACTS_PRELOAD_METHOD_SPECS } from '../shared/protocol/preload-specs.ts'
import { createContractMethodProxy } from './contract-proxy.ts'

const ask = <TResult = unknown>(request: ArtifactRequest): Promise<TResult> =>
  ipcRenderer.invoke(ARTIFACTS_REQUEST, request) as Promise<TResult>

export function createArtifactsBridge(): ArtifactBridge {
  return createContractMethodProxy<ArtifactBridge, ArtifactRequest>(
    ask,
    ARTIFACTS_PRELOAD_METHOD_SPECS,
  )
}
