import type { SessionRecord, VelaRuntime } from '@glows777/vela'
import { firstMessageTitle } from '../shared/local-submit.ts'

const namingByRuntime = new WeakMap<VelaRuntime, Map<string, symbol>>()

export function sessionNaming(runtime: VelaRuntime): Map<string, symbol> {
  let naming = namingByRuntime.get(runtime)
  if (!naming) {
    naming = new Map()
    namingByRuntime.set(runtime, naming)
  }
  return naming
}

export async function nameFirstDesktopMessage(
  runtime: VelaRuntime,
  session: SessionRecord,
  title: string,
): Promise<void> {
  if (
    session.kind === 'hub' ||
    session.name?.trim() ||
    session.hasStoredEntries ||
    session.leafMessageId !== null ||
    session.externalSessionId !== null
  )
    return
  const naming = sessionNaming(runtime)
  if (naming.has(session.id)) return
  const intent = Symbol()
  naming.set(session.id, intent)
  try {
    const current = await runtime.sessions.get(session.id)
    if (current && !current.name?.trim() && naming.get(session.id) === intent) {
      await runtime.sessions.rename(session.id, firstMessageTitle(title))
    }
  } catch (error) {
    console.warn('Could not name the submitted session', session.id, error)
  } finally {
    if (naming.get(session.id) === intent) naming.delete(session.id)
  }
}
