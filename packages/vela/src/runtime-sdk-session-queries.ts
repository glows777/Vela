import { listSessionSummariesFromDb } from './driver/session/db-queries.ts'
import { searchSessionMessages } from './runtime/message-search.ts'
import type { VelaRuntimeEngine } from './runtime/runtime.ts'
import type { VelaRuntime } from './runtime-sdk-types.ts'

export function createSessionQueries(
  engine: VelaRuntimeEngine,
): Pick<
  VelaRuntime['sessions'],
  'listSummaries' | 'searchMessages' | 'messages'
> {
  return {
    listSummaries: async (opts) =>
      listSessionSummariesFromDb(
        engine.db,
        opts?.includeArchived ?? false,
        opts,
      ),
    searchMessages: async (input) => searchSessionMessages(engine.db, input),
    messages: (input) => engine.listSessionMessages(input),
  }
}
