/** Keeps session stops and owner environment changes from admitting overlapping turns. */
export class TurnAdmission {
  private readonly stopping = new Map<string, number>()
  private readonly paused = new Map<string, Set<string>>()

  constructor(
    private readonly environmentOf: (id: string) => string,
    private readonly resume: (id: string) => void,
  ) {}

  isStopping(id: string) {
    return this.stopping.has(id)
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
