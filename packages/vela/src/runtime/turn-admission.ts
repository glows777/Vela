/** Keeps session stops and branch operations from admitting overlapping turns. */
export class TurnAdmission {
  private readonly stopping = new Map<string, number>()

  constructor(private readonly resume: (id: string) => void) {}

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
    if (this.branches.has(id)) {
      this.deferredBranches.add(id)
      return true
    }
    return false
  }
}
