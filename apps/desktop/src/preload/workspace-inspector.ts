import {
  WORKSPACE_INSPECTOR_REQUEST,
  type WorkspaceInspectorBridge,
  type WorkspaceInspectorRequest,
} from '../shared/workspace-inspector.ts'
import { createContractInvoker } from './contract-proxy.ts'

const ask = createContractInvoker<WorkspaceInspectorRequest>(
  WORKSPACE_INSPECTOR_REQUEST,
)

export function createWorkspaceInspectorBridge(): WorkspaceInspectorBridge {
  return {
    gitStatus: (target) => ask({ method: 'gitStatus', target }),
    gitDiff: (target, options) => ask({ method: 'gitDiff', target, options }),
    gitBranchDiff: (target, options) =>
      ask({ method: 'gitBranchDiff', target, options }),
    stage: (target, paths) => ask({ method: 'stage', target, paths }),
    unstage: (target, paths) => ask({ method: 'unstage', target, paths }),
    discard: (target, path, untracked) =>
      ask({ method: 'discard', target, path, untracked }),
    commit: (target, message, options) =>
      ask({ method: 'commit', target, message, stageAll: options?.stageAll }),
    push: (target) => ask({ method: 'push', target }),
    gitLog: (target, limit) => ask({ method: 'gitLog', target, limit }),
    gitCommitDetail: (target, sha) =>
      ask({ method: 'gitCommitDetail', target, sha }),
    gitCommitDiff: (target, sha, path) =>
      ask({ method: 'gitCommitDiff', target, sha, path }),
    listDir: (target, dir) => ask({ method: 'listDir', target, dir }),
    searchFiles: (target, query) =>
      ask({ method: 'searchFiles', target, query }),
    readFile: (target, path) => ask({ method: 'readFile', target, path }),
  }
}
