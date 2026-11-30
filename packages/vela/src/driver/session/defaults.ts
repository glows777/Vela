import { describeModel } from '../../providers/models/index.ts'
import type { ModelInput } from '../../shared/provider-types.ts'
import type { RequestSnapshot } from '../context/request.ts'

export function resolveRunProducer(
  servingModel: ModelInput,
  modelChoice: ModelInput | undefined,
  provider: string,
  channel: string | undefined,
  authMode?: (
    provider: string,
    channel?: string,
  ) => 'api_key' | 'oauth' | undefined,
): string {
  const base = describeModel(servingModel).ref
  const mode =
    typeof modelChoice === 'string' ? authMode?.(provider, channel) : undefined
  return mode === 'oauth' ? `${base}:oauth` : base
}

export async function runPostTurnCompaction(params: {
  enabled: boolean
  signal: AbortSignal
  isDraining: () => boolean
  buildSnapshot: () => Promise<RequestSnapshot>
  compactIfNeeded: (request: RequestSnapshot) => Promise<unknown>
  warn: (msg: string) => void
}): Promise<void> {
  if (!params.enabled || params.signal.aborted || params.isDraining()) return
  try {
    await params.compactIfNeeded(await params.buildSnapshot())
  } catch (error) {
    if (params.signal.aborted || params.isDraining()) throw error
    params.warn(error instanceof Error ? error.message : String(error))
  }
}
