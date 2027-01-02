/**
 * Declarative multi-host routing metadata for host RPC contracts
 * (`herdr`, `projects`, `workspace`).
 *
 * Strictly free of `electron` and runtime `zod` imports.
 */

export type HerdrResponseRewriteKind =
  | 'none'
  | 'terminal'
  | 'nested-terminal'
  | 'rewind-result'
  | 'terminal-field'
  | 'state-terminal-field'
  | 'address-field'
  | 'terminal-address-field'
  | 'interaction-state'
  | 'subagent-detail'
  | 'skill-extraction-snapshot'
  | 'skill-suggestion-action'

type HerdrTerminalFieldPath = 'terminal' | 'input.terminal'

type WorkspaceTerminalFieldPath = 'target.address'

export type TerminalFieldPath =
  | HerdrTerminalFieldPath
  | WorkspaceTerminalFieldPath

export type ProjectResponseRewriteKind =
  | 'none'
  | 'project-list'
  | 'project'
  | 'project-info'
  | 'launch-like'
  | 'handoff'
  | 'threads'
  | 'start-proposed'
  | 'start-all-proposed'
  | 'thread-read'
  | 'terminal-address-field'
  | 'thread'
  | 'cleanup-worktree'
  | 'project-approval'
  | 'wake-thread'
  | 'routine-runs'
  | 'p2p-receipt'
  | 'rewind-message'

export type ProjectKeyFieldPath = 'projectSlug' | 'slug'

export type LocalOnlyRoutingPolicy = {
  readonly kind: 'local-only'
  readonly rejectBridgeField?: TerminalFieldPath
  readonly rejectMessage?: string
}

export type ByTerminalRoutingPolicy<
  TField extends TerminalFieldPath = TerminalFieldPath,
  TRewrite extends HerdrResponseRewriteKind = HerdrResponseRewriteKind,
> = {
  readonly kind: 'by-terminal'
  readonly field: TField
  readonly responseRewrite?: TRewrite
}

export type ByProjectKeyRoutingPolicy = {
  readonly kind: 'by-project-key'
  readonly keyField?: ProjectKeyFieldPath
  readonly responseRewrite?: ProjectResponseRewriteKind
}

export type CustomRoutingPolicy<
  TRewrite extends HerdrResponseRewriteKind | ProjectResponseRewriteKind =
    | HerdrResponseRewriteKind
    | ProjectResponseRewriteKind,
> = {
  readonly kind: 'custom'
  readonly reason: string
  readonly responseRewrite?: TRewrite
}

export type HerdrRoutingPolicy =
  | LocalOnlyRoutingPolicy
  | ByTerminalRoutingPolicy<HerdrTerminalFieldPath, HerdrResponseRewriteKind>
  | CustomRoutingPolicy<HerdrResponseRewriteKind>

export type ProjectsRoutingPolicy =
  | LocalOnlyRoutingPolicy
  | ByProjectKeyRoutingPolicy
  | CustomRoutingPolicy<ProjectResponseRewriteKind>

export type WorkspaceRoutingPolicy =
  | LocalOnlyRoutingPolicy
  | ByTerminalRoutingPolicy<WorkspaceTerminalFieldPath, 'none'>
  | CustomRoutingPolicy<'none'>

export type RpcRoutingPolicy =
  | HerdrRoutingPolicy
  | ProjectsRoutingPolicy
  | WorkspaceRoutingPolicy

export function routeLocalOnly(
  opts?: Omit<LocalOnlyRoutingPolicy, 'kind'>,
): LocalOnlyRoutingPolicy {
  return opts ? { kind: 'local-only', ...opts } : { kind: 'local-only' }
}

export function routeByTerminal<
  TField extends TerminalFieldPath,
  TRewrite extends HerdrResponseRewriteKind = 'none',
>(
  field: TField,
  responseRewrite?: TRewrite,
): ByTerminalRoutingPolicy<TField, TRewrite> {
  return {
    kind: 'by-terminal',
    field,
    ...(responseRewrite !== undefined ? { responseRewrite } : {}),
  }
}

export function routeByProjectKey(
  responseRewrite: ProjectResponseRewriteKind = 'none',
  keyField?: ProjectKeyFieldPath,
): ByProjectKeyRoutingPolicy {
  return {
    kind: 'by-project-key',
    ...(keyField !== undefined ? { keyField } : {}),
    responseRewrite,
  }
}

export function routeCustom<
  TRewrite extends
    | HerdrResponseRewriteKind
    | ProjectResponseRewriteKind = 'none',
>(reason: string, responseRewrite?: TRewrite): CustomRoutingPolicy<TRewrite> {
  return {
    kind: 'custom',
    reason,
    ...(responseRewrite !== undefined ? { responseRewrite } : {}),
  }
}
