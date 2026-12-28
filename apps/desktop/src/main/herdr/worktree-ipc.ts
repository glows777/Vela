/**
 * Pure IPC request validation and dispatch helper for unified local + remote
 * Herdr Git worktree operations. Kept free of `electron` imports for Bun testing.
 */

import type { z } from 'zod'
import {
  HerdrCheckoutPrWorktreeInputSchema,
  HerdrGetWorktreePrStatusInputSchema,
  HerdrInspectWorktreeInputSchema,
  HerdrListWorktreeBranchesInputSchema,
  HerdrLookupWorktreePrInputSchema,
  HerdrRemoveWorktreeInputSchema,
} from '../../shared/protocol/herdr-worktree-schemas.ts'
import type { GitWorktreeService } from './worktree-service.ts'

export type HerdrWorktreeRequestMethod =
  | 'listWorktreeBranches'
  | 'inspectWorktree'
  | 'removeWorktree'
  | 'getWorktreePrStatus'
  | 'lookupWorktreePr'
  | 'checkoutPrWorktree'

export type HerdrWorktreeServiceLike = Pick<
  GitWorktreeService,
  | 'listBranches'
  | 'inspectWorktree'
  | 'removeWorktree'
  | 'getPrStatus'
  | 'lookupPr'
  | 'checkoutPrWorktree'
>

function parseWorktreeInput<T>(
  schema: z.ZodType<T>,
  value: unknown,
  fallback: string,
): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    const message = parsed.error.issues[0]?.message ?? fallback
    if (
      message.includes('exceeds') ||
      message.includes('must be an integer in [')
    ) {
      throw new RangeError(message)
    }
    throw new TypeError(message)
  }
  return parsed.data
}

export function dispatchHerdrWorktreeRequest(
  service: HerdrWorktreeServiceLike | undefined,
  method: HerdrWorktreeRequestMethod,
  request: Record<string, unknown>,
): unknown {
  if (!service) {
    throw new Error('Herdr worktree service is unavailable')
  }
  switch (method) {
    case 'listWorktreeBranches': {
      const input = parseWorktreeInput(
        HerdrListWorktreeBranchesInputSchema,
        request.input,
        'listWorktreeBranches input must be an object',
      )
      return service.listBranches(input.machine ?? null, input.repoPath)
    }
    case 'inspectWorktree': {
      const input = parseWorktreeInput(
        HerdrInspectWorktreeInputSchema,
        request.input,
        'inspectWorktree input must be an object',
      )
      return service.inspectWorktree(input)
    }
    case 'removeWorktree': {
      const input = parseWorktreeInput(
        HerdrRemoveWorktreeInputSchema,
        request.input,
        'removeWorktree input must be an object',
      )
      return service.removeWorktree(input)
    }
    case 'getWorktreePrStatus': {
      const input = parseWorktreeInput(
        HerdrGetWorktreePrStatusInputSchema,
        request.input,
        'getWorktreePrStatus input must be an object',
      )
      return service.getPrStatus(input)
    }
    case 'lookupWorktreePr': {
      const input = parseWorktreeInput(
        HerdrLookupWorktreePrInputSchema,
        request.input,
        'lookupWorktreePr input must be an object',
      )
      return service.lookupPr(input)
    }
    case 'checkoutPrWorktree': {
      const input = parseWorktreeInput(
        HerdrCheckoutPrWorktreeInputSchema,
        request.input,
        'checkoutPrWorktree input must be an object',
      )
      return service.checkoutPrWorktree(input)
    }
  }
}
