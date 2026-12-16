/** Keeps session stops and owner environment changes from admitting overlapping turns. */
export class TurnAdmission {
  private readonly preparingFirstPrompt = new Map<string, Promise<unknown>>()
  private readonly stopping = new Map<string, number>()
  private readonly restarting = new Set<string>()
  private readonly paused = new Map<string, Set<string>>()

  constructor(
    private readonly environmentOf: (id: string) => string,
    private readonly resume: (id: string) => void,
    private readonly reschedule?: () => void,
  ) {}

  private updateDeferred?: Set<string>

  get busy() {
    return (
      this.preparingFirstPrompt.size +
        this.branches.size +
        this.stopping.size +
        this.restarting.size +
        this.paused.size >
      0
    )
  }

  get updating() {
    return !!this.updateDeferred
  }

  pauseForUpdate() {
    this.updateDeferred ??= new Set()
    this.reschedule?.()
  }

  resumeAfterUpdate() {
    const deferred = this.updateDeferred
    if (!deferred) return
    this.updateDeferred = undefined
    this.reschedule?.()
    for (const id of deferred) this.resume(id)
  }

  private readonly branches = new Map<string, Promise<void>>()
  private readonly deferredBranches = new Set<string>()
  isBranching(id: string) {
    return this.branches.has(id)
  }
  assertNotBranching(id: string) {
    if (this.isBranching(id))
      throw Error('A branch operation is in progress. Retry after it finishes.')
  }
  async withBranch<T>(id: string, action: () => Promise<T>) {
    const previous = this.branches.get(id)
    let release!: () => void
    const pending = new Promise<void>((done) => {
      release = done
    })
    this.branches.set(id, pending)
    if (previous) await previous
    try {
      return await action()
    } finally {
      release()
      if (this.branches.get(id) === pending) {
        this.branches.delete(id)
        if (this.deferredBranches.delete(id)) this.resume(id)
      }
    }
  }

  isPreparingFirstPrompt(id: string) {
    return this.preparingFirstPrompt.has(id)
  }

  async submitWithWorktree<T>(
    id: string,
    attach: boolean,
    prepare: () => Promise<T>,
    submit: () => T,
  ): Promise<T> {
    this.assertNotBranching(id)
    const pending = this.preparingFirstPrompt.get(id)
    if (pending) {
      await pending
      return submit()
    }
    if (!attach) return submit()
    const preparation = prepare()
    this.preparingFirstPrompt.set(id, preparation)
    try {
      return await preparation
    } finally {
      this.preparingFirstPrompt.delete(id)
    }
  }

  isStopping(id: string) {
    return this.stopping.has(id)
  }

  isRestarting(id: string) {
    return this.restarting.has(id)
  }

  enterRestart(id: string) {
    this.restarting.add(id)
  }

  leaveRestart(id: string) {
    this.restarting.delete(id)
  }

  enterStop(id: string) {
    this.stopping.set(id, (this.stopping.get(id) ?? 0) + 1)
  }

  leaveStop(id: string) {
    const depth = (this.stopping.get(id) ?? 0) - 1
    if (depth > 0) this.stopping.set(id, depth)
    else {
      this.stopping.delete(id)
      this.resume(id)
    }
  }

  deferWake(id: string) {
    if (this.updateDeferred) {
      this.updateDeferred.add(id)
      return true
    }
    if (this.branches.has(id)) {
      this.deferredBranches.add(id)
      return true
    }
    if (!this.paused.size) return false
    const deferred = this.paused.get(this.environmentOf(id))
    deferred?.add(id)
    return Boolean(deferred)
  }

  async withEnvironmentPaused<T>(
    name: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    if (this.paused.has(name))
      throw Error(
        `Environment "${name}" is being updated; retry after it finishes`,
      )
    const deferred = new Set<string>()
    this.paused.set(name, deferred)
    try {
      return await operation()
    } finally {
      this.paused.delete(name)
      for (const id of deferred) this.resume(id)
    }
  }
}
