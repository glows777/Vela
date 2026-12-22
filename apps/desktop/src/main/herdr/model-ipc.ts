/**
 * Pure IPC request validation and dispatch helpers for Herdr model/effort/mode control.
 * Kept free of `electron` imports so unit tests can exercise it directly under Bun.
 */

import type {
  HerdrModelChangeInput,
  HerdrModelChangeResult,
  HerdrModelState,
} from '../../shared/herdr.ts'
import { getMainTranslator } from '../i18n.ts'
import { isRecord } from './model.ts'

const MAX_TERMINAL_LENGTH = 256
const MAX_BINDING_LENGTH = 256
const MAX_MODEL_LENGTH = 256
const MAX_TOKEN_LENGTH = 64

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/C1 controls in identifiers
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/C1 controls and whitespace in model/effort/mode tokens
const UNSAFE_TOKEN_RE = /[\s\x00-\x1f\x7f-\x9f]/

export type HerdrModelServiceLike = {
  read(terminal: string, refresh?: boolean): Promise<HerdrModelState | null>
  apply(input: HerdrModelChangeInput): Promise<HerdrModelChangeResult>
}

function assertIdentifier(
  value: unknown,
  name: string,
  maxLen: number,
): string {
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string`)
  if (value.length > maxLen) {
    throw new RangeError(`${name} exceeds ${maxLen} characters`)
  }
  if (value.length === 0 || CONTROL_CHARS_RE.test(value)) {
    throw new TypeError(`${name} must be a non-empty valid identifier`)
  }
  return value
}

function assertToken(value: unknown, name: string, maxLen: number): string {
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string`)
  if (value.length > maxLen) {
    throw new RangeError(`${name} exceeds ${maxLen} characters`)
  }
  if (value.length === 0 || UNSAFE_TOKEN_RE.test(value)) {
    throw new TypeError(
      `${name} must be a non-empty token without spaces or control characters`,
    )
  }
  return value
}

function assertModelChangeInput(value: unknown): HerdrModelChangeInput {
  if (!isRecord(value)) {
    throw new TypeError('applyModelChange input must be an object')
  }
  const terminal = assertIdentifier(
    value.terminal,
    'terminal',
    MAX_TERMINAL_LENGTH,
  )
  const binding = assertIdentifier(value.binding, 'binding', MAX_BINDING_LENGTH)
  if (!isRecord(value.change) || typeof value.change.kind !== 'string') {
    throw new TypeError('change must be an object with a valid kind')
  }
  switch (value.change.kind) {
    case 'model':
      return {
        terminal,
        binding,
        change: {
          kind: 'model',
          model: assertToken(
            value.change.model,
            'change.model',
            MAX_MODEL_LENGTH,
          ),
        },
      }
    case 'effort':
      return {
        terminal,
        binding,
        change: {
          kind: 'effort',
          effort: assertToken(
            value.change.effort,
            'change.effort',
            MAX_TOKEN_LENGTH,
          ),
        },
      }
    case 'mode':
      return {
        terminal,
        binding,
        change: {
          kind: 'mode',
          mode: assertToken(value.change.mode, 'change.mode', MAX_TOKEN_LENGTH),
        },
      }
    default:
      throw new TypeError("change.kind must be 'model', 'effort', or 'mode'")
  }
}

export async function dispatchHerdrModelRequest(
  service: HerdrModelServiceLike | undefined,
  method: 'getModelControl' | 'applyModelChange',
  request: Record<string, unknown>,
): Promise<HerdrModelState | null | HerdrModelChangeResult> {
  if (method === 'getModelControl') {
    const terminal = assertIdentifier(
      request.terminal,
      'terminal',
      MAX_TERMINAL_LENGTH,
    )
    if (request.refresh !== undefined && typeof request.refresh !== 'boolean') {
      throw new TypeError('refresh must be a boolean')
    }
    if (!service) return null
    return service.read(terminal, request.refresh ?? false)
  }

  const input = assertModelChangeInput(request.input)
  if (!service) {
    return {
      ok: false,
      code: 'failed',
      message: getMainTranslator()('main.herdr.model.serviceUnavailable'),
    }
  }
  return service.apply(input)
}
