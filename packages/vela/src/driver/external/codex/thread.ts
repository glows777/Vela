import { z } from 'zod'
import type { NativeOpen } from '../transport.ts'
import { allowedModes } from './models.ts'
import { checkDirectory, fullAccess, openPolicy, readConfig } from './policy.ts'
import { settings } from './settings.ts'
import { Refusal, type Wire } from './wire.ts'

const turn = z.object({
  id: z.string().min(1),
  status: z.enum(['completed', 'failed', 'interrupted', 'inProgress']),
})
const session = settings.extend({
  thread: z.object({
    id: z.string().min(1),
    forkedFromId: z.string().nullable(),
    ephemeral: z.literal(false),
    environments: z.unknown(),
    cwd: z.string(),
  }),
})
async function history(wire: Wire, threadId: string) {
  const turns = await wire.pages(
    'thread/turns/list',
    { threadId, sortDirection: 'asc', itemsView: 'notLoaded' },
    turn,
  )
  if (
    new Set(turns.map((t) => t.id)).size !== turns.length ||
    turns.some((t) => t.status === 'inProgress')
  )
    throw Error('Codex history is ambiguous or still active')
  return turns
}
async function config(
  wire: Wire,
  cwd: string,
  control?: NativeOpen['control'],
) {
  await readConfig(wire, cwd)
  if (!control) return
  return {
    mcp_servers: {
      vela_runtime: {
        url: control.url,
        http_headers: { Authorization: `Bearer ${control.token}` },
        required: true,
      },
    },
  }
}
export async function openThread(wire: Wire, options: NativeOpen) {
  const { previous, cwd, model } = options
  if (
    (!previous && options.history !== 'new') ||
    (previous && options.history === 'new')
  )
    throw Error('Missing native Codex binding. Start a new session.')
  if (options.branching && !previous)
    throw Error('A persisted Codex source is required to branch')
  const prior =
    previous && !options.branching
      ? await history(wire, previous).catch((error) => {
          if (!(error instanceof Refusal) || options.history !== 'unsent')
            throw error
          return []
        })
      : []
  if (
    previous &&
    !options.branching &&
    !prior.length &&
    options.history !== 'unsent'
  )
    throw Error(
      'Codex history missing. Refusing to start a replacement thread.',
    )
  function check(result: z.infer<typeof session>, root: string) {
    checkDirectory(result, root)
    if (model && model !== result.model)
      throw Error('Codex did not honor the requested model')
    return result.thread.id
  }
  // A warm source already has a writer. A separate fork process reads
  // persisted history without resuming that source or receiving its grant.
  async function acquire() {
    const policy = await openPolicy(options, wire)
    // The process is already in the checkout. Supplying cwd on start can
    // persist a project trust decision in the owner's config.
    const initial = {
      model,
      config: await config(wire, cwd, options.control),
      ...policy?.params,
    }
    const resumed = previous
      ? await wire
          .request(
            'thread/resume',
            { ...initial, cwd, threadId: previous, excludeTurns: true },
            session,
          )
          .catch((error) => {
            if (
              options.history !== 'unsent' ||
              prior.length ||
              !(error instanceof Refusal && error.missing)
            )
              throw error
            return undefined
          })
      : undefined
    const response =
      resumed ??
      (await wire.request(
        'thread/start',
        { ...initial, ephemeral: false, allowProviderModelFallback: false },
        session,
      ))
    const id = check(response, cwd)
    policy?.check(response)
    if (resumed && id !== previous)
      throw Error('Codex resumed a different thread')

    return { id, settings: response }
  }
  const opened =
    options.branching && previous
      ? { id: previous, settings: undefined }
      : await acquire()
  const { id } = opened
  const tip = prior.at(-1)
  return {
    ...opened,
    tip: tip?.status === 'completed' ? tip.id : undefined,
    async branch(entry?: string, target = cwd) {
      const turns = await history(wire, id)
      const index =
        entry === undefined
          ? turns.length - 1
          : turns.findIndex((t) => t.id === entry)
      const boundary = turns[index]
      if (boundary?.status !== 'completed')
        throw Error('Select a completed Codex turn to fork')
      await allowedModes(wire, target, null)
      const fork = await wire.request(
        'thread/fork',
        {
          cwd: target,
          model,
          config: await config(wire, target),
          ...fullAccess.params,
          threadId: id,
          lastTurnId: boundary.id,
          ephemeral: false,
          excludeTurns: true,
        },
        session,
      )
      const file = check(fork, target)
      fullAccess.check(fork)
      if (file === id || fork.thread.forkedFromId !== id)
        throw Error('Codex returned an unrelated fork')
      const child = await history(wire, file)
      if (
        child.length !== index + 1 ||
        child.some(
          (t, i) => t.id !== turns[i]?.id || t.status !== turns[i]?.status,
        )
      )
        throw Error('Codex fork does not match the requested history')
      return { cancelled: false, file }
    },
  }
}
