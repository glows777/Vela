import { posix } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { ExecutionEnv, ExecutionLocation } from '../shared/execution.ts'
import {
  createDockerProvider,
  type DockerProviderOptions,
} from './docker/provider.ts'
import {
  type EnvironmentBoundaryPolicy,
  parseEnvironmentSpec,
} from './environment-types.ts'
import type { SandboxHandle, SandboxProvider } from './sandbox-provider.ts'

import { resolveSkillBundles } from './skill-materializer.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function deepEqualConfigValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false
    }
    return a.every((item, idx) => deepEqualConfigValue(item, b[idx]))
  }
  if (isRecord(a) && isRecord(b)) {
    const keysA = Object.keys(a)
    const keysB = Object.keys(b)
    if (keysA.length !== keysB.length) return false
    return keysA.every(
      (key) => Object.hasOwn(b, key) && deepEqualConfigValue(a[key], b[key]),
    )
  }
  return false
}

export interface EnvironmentRegistryOptions {
  dataDir: string
  environments?: unknown
  hostEnv?: Record<string, string | undefined>
  guestPath?: string
  dockerHost?: string
}

const providerOverride = Symbol('test sandbox provider')

/** Internal-only helper for injecting mock Docker adapters without exposing hooks in the public `.d.ts` constructor. */
export function createEnvironmentRegistryForTest(
  options: EnvironmentRegistryOptions &
    DockerProviderOptions & { provider?: SandboxProvider },
): EnvironmentRegistry {
  const injected = {
    ...options,
    [providerOverride]: options.provider ?? createDockerProvider(options),
  }
  return new EnvironmentRegistry(injected)
}

const envRegistryUpdaters = new WeakMap<
  EnvironmentRegistry,
  (next: unknown) => void
>()

/** Internal-only helper to hot-reload owner `environments` config for subsequent resolves without tearing down active sessions. */
export function updateEnvironmentRegistryConfig(
  registry: EnvironmentRegistry,
  environments: unknown,
): void {
  envRegistryUpdaters.get(registry)?.(environments)
}

/**
 * Owns environment definitions and shares live sandbox handles across sessions.
 */
export class EnvironmentRegistry {
  readonly dataDir: string
  private skillAgentDir: string
  private definitions: Record<string, unknown>
  private readonly hostEnv: Record<string, string | undefined>
  private readonly provider: SandboxProvider
  private readonly opened = new Map<string, Promise<SandboxHandle>>()
  private readonly locks = new Map<string, Promise<unknown>>()
  private readonly cleanups = new Set<Promise<void>>()
  private readonly cleanupErrors: unknown[] = []
  private disposing: Promise<void> | undefined
  private disposed = false

  constructor(options: EnvironmentRegistryOptions) {
    this.dataDir = options.dataDir
    this.skillAgentDir = options.dataDir
    this.hostEnv = options.hostEnv ?? {}
    this.provider =
      (options as { [providerOverride]?: SandboxProvider })[providerOverride] ??
      createDockerProvider({
        guestPath: options.guestPath,
        dockerHost: options.dockerHost,
      })
    if (options.environments === undefined) {
      this.definitions = {}
    } else {
      if (!isRecord(options.environments))
        throw Error('Owner environments must be an object')
      this.definitions = structuredClone(options.environments)
    }
    envRegistryUpdaters.set(this, (nextEnvironments) => {
      if (this.disposed) return
      const nextDefs =
        nextEnvironments === undefined
          ? {}
          : isRecord(nextEnvironments)
            ? structuredClone(nextEnvironments)
            : undefined
      if (!nextDefs) {
        throw Error('Owner environments must be an object')
      }
      const prevDefs = this.definitions
      const keys = new Set([...Object.keys(prevDefs), ...Object.keys(nextDefs)])
      for (const name of keys) {
        if (!this.opened.has(name)) continue
        if (!deepEqualConfigValue(prevDefs[name], nextDefs[name])) {
          throw Error(
            `Docker configuration for "${name}" changed while already open; explicit owner restart required`,
          )
        }
      }
      this.definitions = nextDefs
    })
  }

  /** @internal Watch only the original instance. This never opens a replacement sandbox. */
  watchInstanceRemoval(environment: string) {
    const pending = this.opened.get(environment)
    if (!pending) return
    return async (signal: AbortSignal) => {
      const handle = await pending
      // Docker may close exec while the dying container is still inspectable.
      while ((await handle.status(signal)) !== 'missing')
        await delay(200, undefined, { signal })
    }
  }

  /** @internal Raw owner declarations (host references have not been interpolated). */
  ownerDefinitions() {
    return structuredClone(this.definitions)
  }

  private specChanged(name: string, next: unknown) {
    return (
      !Object.hasOwn(this.definitions, name) ||
      !deepEqualConfigValue(
        parseEnvironmentSpec(name, this.definitions[name]),
        parseEnvironmentSpec(name, next),
      )
    )
  }

  /** @internal Serialize config publication and sandbox lifetime with ordinary resolves. */
  async applyOwnerChange(
    name: string,
    action: 'save' | 'delete' | 'restart',
    options: {
      next?: unknown
      publish?: () => void
      beforeReplace?: () => Promise<void>
      checkReferences?: () => void
    } = {},
  ): Promise<void> {
    const { next, publish, beforeReplace, checkReferences } = options
    const drain = await this.serialized(name, async () => {
      if (this.disposed) throw Error('EnvironmentRegistry has been disposed')
      const handle = await this.opened.get(name)
      const changed = action === 'save' && this.specChanged(name, next)
      const ctx = { name, dataDir: this.dataDir, hostEnv: this.hostEnv }
      const instanceId =
        handle?.instanceId ??
        (changed || action === 'delete'
          ? await this.provider.findExisting?.(ctx)
          : undefined)
      if (changed && instanceId && beforeReplace) return beforeReplace
      if (
        (instanceId && (action !== 'save' || changed)) ||
        action === 'restart'
      ) {
        checkReferences?.()
        if (handle) {
          await handle.cleanup()
          this.opened.delete(name)
          checkReferences?.()
        }
        await this.provider.remove?.(ctx, instanceId)
      }
      if (action === 'restart') return
      let replacement: SandboxHandle | undefined
      if (changed && instanceId) {
        const spec = parseEnvironmentSpec(name, next)
        replacement = await this.provider.open(spec, {
          ...ctx,
          cwd: handle?.env.cwd ?? '/workspace',
          agentDir: this.skillAgentDir,
        })
      }
      try {
        publish?.()
      } catch (error) {
        if (replacement) {
          await replacement.cleanup()
          await this.provider.remove?.(ctx, replacement.instanceId)
        }
        throw error
      }
      if (action === 'delete') delete this.definitions[name]
      else
        this.definitions = {
          ...this.definitions,
          [name]: structuredClone(next),
        }
      if (replacement) this.opened.set(name, Promise.resolve(replacement))
    })
    if (drain) {
      // A stopping worker can itself be waiting on resolve(). Drain it outside
      // the per-name lock, while the caller still holds the admission barrier.
      await drain()
      await this.applyOwnerChange(name, action, { next, publish })
    }
  }

  hasDockerEnvironments(): boolean {
    return Object.keys(this.definitions).length > 0
  }

  has(environment: string): boolean {
    return (
      environment === 'local' || Object.hasOwn(this.definitions, environment)
    )
  }

  /** @internal Owner policy for a configured non-local environment. */
  policyFor(environment: string): EnvironmentBoundaryPolicy | undefined {
    if (
      environment === 'local' ||
      !Object.hasOwn(this.definitions, environment)
    )
      return
    return parseEnvironmentSpec(environment, this.definitions[environment])
      .policy
  }

  /** @internal A supplied registry can store Docker data separately from the runtime owner directory. */
  setSkillAgentDir(agentDir: string) {
    this.skillAgentDir = agentDir
  }

  /** @internal Refresh the open sandbox when loading a new session resource snapshot. */
  async refreshSkills(environment: string, signal: AbortSignal) {
    return this.serialized(environment, async () => {
      const handle = await this.opened.get(environment)
      const names = this.policyFor(environment)?.skills
      if (!handle?.materializeSkills || !names?.length) return []
      return handle.materializeSkills(
        await resolveSkillBundles(this.skillAgentDir, names, signal),
        signal,
      )
    })
  }

  osFor(environment: string): string {
    if (environment === 'local') return process.platform
    if (Object.hasOwn(this.definitions, environment)) return 'linux'
    return process.platform
  }

  networkMode(environment: string): 'on' | 'off' | 'restricted' {
    return this.policyFor(environment)?.network ?? 'on'
  }

  private normalizeCwd(cwd: string): string {
    if (!posix.isAbsolute(cwd) || cwd.includes('\0')) {
      throw Error('An absolute Docker working directory is required')
    }
    return posix.resolve('/', cwd)
  }

  async resolve(target: {
    sessionId: string
    location: ExecutionLocation
  }): Promise<ExecutionEnv | undefined> {
    if (this.disposed) throw Error('EnvironmentRegistry has been disposed')
    const name = target.location.environment
    if (name === 'local' || !Object.hasOwn(this.definitions, name)) return
    const normalizedCwd = this.normalizeCwd(target.location.cwd)
    return this.serialized(name, async () => {
      if (!Object.hasOwn(this.definitions, name)) return
      for (;;) {
        if (this.disposed) throw Error('EnvironmentRegistry has been disposed')
        const cached = this.opened.get(name)
        if (cached) {
          let handle: SandboxHandle | undefined
          try {
            handle = await cached
          } catch {
            if (this.opened.get(name) === cached) this.opened.delete(name)
          }
          if (handle) {
            const status = await handle.status()
            if (this.disposed)
              throw Error('EnvironmentRegistry has been disposed')
            // If invalidated or replaced while the probe was in flight, re-resolve.
            if (this.opened.get(name) !== cached) continue
            if (status === 'running') return handle.scopeToCwd(normalizedCwd)
            this.opened.delete(name)
            await this.trackCleanup(handle.cleanup(), false)
          }
        }
        const spec = parseEnvironmentSpec(name, this.definitions[name])
        const pending = this.provider.open(spec, {
          name,
          cwd: normalizedCwd,
          dataDir: this.dataDir,
          hostEnv: this.hostEnv,
          ...(spec.policy.skills?.length
            ? { agentDir: this.skillAgentDir }
            : {}),
        })
        this.opened.set(name, pending)
        try {
          const opened = await pending
          if (this.disposed) {
            if (this.opened.get(name) === pending) this.opened.delete(name)
            await this.trackCleanup(opened.cleanup(), false)
            throw Error('EnvironmentRegistry has been disposed')
          }
          if (this.opened.get(name) !== pending) {
            await this.trackCleanup(opened.cleanup(), false)
            continue
          }
          return opened.scopeToCwd(normalizedCwd)
        } catch (error) {
          if (this.opened.get(name) === pending) this.opened.delete(name)
          throw error
        }
      }
    })
  }

  invalidate(location: ExecutionLocation): void {
    const key = location.environment
    const pending = this.opened.get(key)
    if (!pending) return
    this.opened.delete(key)
    const cleanup = pending.then(
      (env) => env.cleanup(),
      () => {},
    )
    this.trackCleanup(cleanup, true)
  }

  dispose(): Promise<void> {
    this.disposed = true
    this.disposing ??= (async () => {
      await Promise.allSettled([...this.locks.values()])
      const pending = [...this.opened.values()]
      this.opened.clear()
      const results = await Promise.allSettled(pending)
      for (const result of results) {
        if (result.status === 'fulfilled') {
          this.trackCleanup(result.value.cleanup(), true)
        }
      }
      while (this.cleanups.size > 0) {
        await Promise.allSettled([...this.cleanups])
      }
      const errors = this.cleanupErrors.splice(0)
      if (errors.length === 1) throw errors[0]
      if (errors.length > 1)
        throw new AggregateError(errors, 'EnvironmentRegistry disposal failed')
    })()
    return this.disposing
  }

  private trackCleanup(
    promise: Promise<void>,
    collectError: boolean,
  ): Promise<void> {
    const tracked = promise
      .catch((error) => {
        if (collectError) this.cleanupErrors.push(error)
      })
      .finally(() => {
        this.cleanups.delete(tracked)
      })
    this.cleanups.add(tracked)
    return tracked
  }

  private serialized<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(task)
    const settled = next.then(
      () => {},
      () => {},
    )
    this.locks.set(key, settled)
    void settled.finally(() => {
      if (this.locks.get(key) === settled) this.locks.delete(key)
    })
    return next
  }
}
