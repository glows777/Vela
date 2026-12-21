/**
 * Host-side structural, security, and error validation for payloads crossing
 * the QuickJS-NG VM boundary.
 *
 * Even if untrusted guest code mutates JS prototypes or globals inside the VM,
 * every `VelaUiTree` and `VelaUiAction[]` emitted by the VM must pass strict
 * allowlist, prop-hygiene, node/depth-budget, and action-size checks here.
 */

import {
  isVelaUiHandlerRef,
  isVelaUiNodeType,
  VELA_UI_LIMITS,
  type VelaUiAction,
  type VelaUiChild,
  type VelaUiError,
  type VelaUiErrorCode,
  type VelaUiNode,
  type VelaUiPropValue,
  type VelaUiTree,
} from '../../shared/intelligent-ui/types.ts'

const FORBIDDEN_PROP_KEYS = new Set([
  'style',
  'className',
  'class',
  'dangerouslySetInnerHTML',
  'innerHTML',
  'outerHTML',
  'srcDoc',
  'srcdoc',
  'href',
  '__proto__',
  'constructor',
  'prototype',
])

const EVENT_PROP_RE = /^on[A-Z]/
const MAX_PROP_DEPTH = 8
const MAX_ACTIONS_PER_DISPATCH = 8
const MAX_KEY_LENGTH = 512

export class SandboxValidationError extends Error {
  readonly code: VelaUiErrorCode

  constructor(code: VelaUiErrorCode, message: string) {
    super(message)
    this.name = 'SandboxValidationError'
    this.code = code
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function validatePropValue(value: unknown, depth: number): VelaUiPropValue {
  if (depth > MAX_PROP_DEPTH) {
    throw new SandboxValidationError(
      'security_error',
      'SecurityError: Prop nesting exceeded maximum depth.',
    )
  }
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return value
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new SandboxValidationError(
        'security_error',
        'SecurityError: Non-finite number in UI props.',
      )
    }
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => validatePropValue(item, depth + 1))
  }
  if (isPlainRecord(value)) {
    if (isVelaUiHandlerRef(value)) {
      return { __velaHandler: value.__velaHandler }
    }
    const clean: Record<string, VelaUiPropValue> = {}
    for (const [k, v] of Object.entries(value)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
        throw new SandboxValidationError(
          'security_error',
          `SecurityError: Forbidden property key "${k}" in UI props.`,
        )
      }
      if (v !== undefined) {
        clean[k] = validatePropValue(v, depth + 1)
      }
    }
    return clean
  }
  throw new SandboxValidationError(
    'security_error',
    'SecurityError: Unsupported value type in UI props.',
  )
}

/**
 * Caps one `<Markdown>` node at `maxMarkdownBytes` UTF-8 bytes across its
 * `content` prop and string children so large documents never ride the VNode IPC.
 */
function assertMarkdownWithinBudget(
  props: Readonly<Record<string, VelaUiPropValue>>,
  children: readonly unknown[],
): void {
  let bytes =
    typeof props.content === 'string'
      ? Buffer.byteLength(props.content, 'utf8')
      : 0
  for (const child of children) {
    if (typeof child === 'string') bytes += Buffer.byteLength(child, 'utf8')
  }
  if (bytes > VELA_UI_LIMITS.maxMarkdownBytes) {
    throw new SandboxValidationError(
      'node_limit',
      `<Markdown> content exceeded ${VELA_UI_LIMITS.maxMarkdownBytes} UTF-8 bytes (${bytes}).`,
    )
  }
}

function validateNode(
  raw: unknown,
  depth: number,
  stats: { nodeCount: number; maxDepth: number },
): VelaUiNode {
  if (!isPlainRecord(raw)) {
    throw new SandboxValidationError(
      'security_error',
      'SecurityError: Invalid UI node payload from sandbox.',
    )
  }
  if (depth > VELA_UI_LIMITS.maxDepth) {
    throw new SandboxValidationError(
      'depth_limit',
      `UI tree exceeded maximum nesting depth of ${VELA_UI_LIMITS.maxDepth}.`,
    )
  }
  stats.nodeCount++
  if (stats.nodeCount > VELA_UI_LIMITS.maxNodes) {
    throw new SandboxValidationError(
      'node_limit',
      `UI tree exceeded maximum of ${VELA_UI_LIMITS.maxNodes} nodes.`,
    )
  }
  if (depth > stats.maxDepth) stats.maxDepth = depth

  const { key, type, props, children } = raw
  if (
    typeof key !== 'string' ||
    key.length === 0 ||
    key.length > MAX_KEY_LENGTH
  ) {
    throw new SandboxValidationError(
      'security_error',
      'SecurityError: UI node has an invalid reconciliation key.',
    )
  }
  if (!isVelaUiNodeType(type)) {
    throw new SandboxValidationError(
      'security_error',
      `SecurityError: Unsupported UI component <${String(type)}>.`,
    )
  }
  if (!isPlainRecord(props)) {
    throw new SandboxValidationError(
      'security_error',
      'SecurityError: UI node props must be a plain object.',
    )
  }
  if (!Array.isArray(children)) {
    throw new SandboxValidationError(
      'security_error',
      'SecurityError: UI node children must be an array.',
    )
  }

  const cleanProps: Record<string, VelaUiPropValue> = {}
  for (const [k, v] of Object.entries(props)) {
    if (FORBIDDEN_PROP_KEYS.has(k)) {
      throw new SandboxValidationError(
        'security_error',
        `SecurityError: Forbidden prop "${k}" on <${type}>.`,
      )
    }
    if (EVENT_PROP_RE.test(k) && !isVelaUiHandlerRef(v)) {
      throw new SandboxValidationError(
        'security_error',
        `SecurityError: Event prop "${k}" on <${type}> must be a handler reference.`,
      )
    }
    if (v !== undefined) {
      cleanProps[k] = validatePropValue(v, 0)
    }
  }

  if (type === 'Markdown') assertMarkdownWithinBudget(cleanProps, children)

  const cleanChildren: VelaUiChild[] = children.map((child) => {
    if (typeof child === 'string') return child
    return validateNode(child, depth + 1, stats)
  })

  return {
    key,
    type,
    props: cleanProps,
    children: cleanChildren,
  }
}

/** Validates and reconstructs a `VelaUiTree` emitted across the VM boundary. */
export function validateSandboxTree(raw: unknown): VelaUiTree {
  if (!isPlainRecord(raw) || raw.version !== 1) {
    throw new SandboxValidationError(
      'security_error',
      'SecurityError: Sandbox returned an invalid UI tree envelope.',
    )
  }
  if (raw.root === null) {
    return { version: 1, root: null, nodeCount: 0, maxDepth: 0 }
  }
  const stats = { nodeCount: 0, maxDepth: 0 }
  const root = validateNode(raw.root, 1, stats)
  return {
    version: 1,
    root,
    nodeCount: stats.nodeCount,
    maxDepth: stats.maxDepth,
  }
}

/** Validates host actions returned by a sandbox event dispatch. */
export function validateSandboxActions(
  raw: unknown,
  allowActions: boolean,
): VelaUiAction[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw new SandboxValidationError(
      'security_error',
      'SecurityError: Sandbox actions payload must be an array.',
    )
  }
  if (!allowActions) {
    if (raw.length > 0) {
      throw new SandboxValidationError(
        'security_error',
        'SecurityError: Host actions require explicit user interaction.',
      )
    }
    return []
  }
  if (raw.length > MAX_ACTIONS_PER_DISPATCH) {
    throw new SandboxValidationError(
      'security_error',
      `SecurityError: Too many host actions (${raw.length} > ${MAX_ACTIONS_PER_DISPATCH}).`,
    )
  }
  const actions: VelaUiAction[] = []
  for (const item of raw) {
    if (!isPlainRecord(item)) {
      throw new SandboxValidationError(
        'security_error',
        'SecurityError: Invalid host action payload.',
      )
    }
    const { type, text } = item
    if (type !== 'sendToAgent' && type !== 'copyText') {
      throw new SandboxValidationError(
        'security_error',
        `SecurityError: Unsupported host action "${String(type)}".`,
      )
    }
    if (typeof text !== 'string') {
      throw new SandboxValidationError(
        'security_error',
        `SecurityError: Host action "${type}" text must be a string.`,
      )
    }
    if (Buffer.byteLength(text, 'utf8') > VELA_UI_LIMITS.maxActionTextBytes) {
      throw new SandboxValidationError(
        'security_error',
        `SecurityError: Host action "${type}" exceeds ${VELA_UI_LIMITS.maxActionTextBytes} bytes.`,
      )
    }
    actions.push({ type, text })
  }
  return actions
}

export function extractVmErrorMessage(dumped: unknown): string {
  if (typeof dumped === 'string') return dumped
  if (dumped && typeof dumped === 'object') {
    const obj = dumped as { name?: unknown; message?: unknown }
    const name = typeof obj.name === 'string' ? obj.name : ''
    const message = typeof obj.message === 'string' ? obj.message : ''
    if (name && message && !message.startsWith(`${name}:`)) {
      return `${name}: ${message}`
    }
    if (message) return message
    if (name) return name
  }
  return String(dumped ?? 'Unknown sandbox error')
}

export function classifyVmError(
  dumped: unknown,
  interrupted: boolean,
  memoryExceeded: boolean,
  evalTimeoutMs: number,
  memoryBytes: number,
): VelaUiError {
  if (memoryExceeded) {
    const mib = Math.round(memoryBytes / (1024 * 1024))
    return {
      code: 'memory_limit',
      message: `Interactive view exceeded the ${mib} MiB memory limit.`,
    }
  }
  const raw = extractVmErrorMessage(dumped)
  if (interrupted || /\binterrupted\b/i.test(raw)) {
    return {
      code: 'timeout',
      message: `Interactive view exceeded the ${evalTimeoutMs} ms execution budget.`,
    }
  }
  if (/out of memory/i.test(raw)) {
    const mib = Math.round(memoryBytes / (1024 * 1024))
    return {
      code: 'memory_limit',
      message: `Interactive view exceeded the ${mib} MiB memory limit.`,
    }
  }
  const nodeLimitIdx = raw.indexOf('__VELA_NODE_LIMIT__:')
  if (nodeLimitIdx >= 0) {
    return {
      code: 'node_limit',
      message: raw.slice(nodeLimitIdx + '__VELA_NODE_LIMIT__:'.length).trim(),
    }
  }
  const depthLimitIdx = raw.indexOf('__VELA_DEPTH_LIMIT__:')
  if (depthLimitIdx >= 0) {
    return {
      code: 'depth_limit',
      message: raw.slice(depthLimitIdx + '__VELA_DEPTH_LIMIT__:'.length).trim(),
    }
  }
  const secIdx = raw.indexOf('SecurityError:')
  if (secIdx >= 0) {
    return { code: 'security_error', message: raw.slice(secIdx).trim() }
  }
  return { code: 'runtime_error', message: raw }
}

export function toValidationError(err: unknown): VelaUiError {
  if (err instanceof SandboxValidationError) {
    return { code: err.code, message: err.message }
  }
  return {
    code: 'security_error',
    message: err instanceof Error ? err.message : String(err),
  }
}
