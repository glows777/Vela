/**
 * Model and reasoning-effort catalog discovery + TTL cache driven by
 * `HerdrEngineAdapter.model.catalog` and `HerdrEngineAdapter.cli.configEnvVar`.
 */

import { homedir } from 'node:os'
import type { HerdrModelChoice, HerdrModelVia } from '../../shared/herdr.ts'
import { parseAgyModels } from './adapters/agy/fallback-picker.ts'
import { parseClaudeInitializeModels } from './adapters/claude/fallback-picker.ts'
import { parseCodexCatalogModels } from './adapters/codex/fallback-picker.ts'
import { sortEfforts } from './adapters/fallback-screen-shared.ts'
import { parsePiModels } from './adapters/pi/fallback-screen.ts'
import { requireHerdrEngineAdapter } from './adapters/registry.ts'
import type { HerdrClient } from './client.ts'
import {
  CODEX_REMOTE_CATALOG_SCRIPT,
  parseCodexConfigCatalogPath,
  probeCodexLocalCatalog,
  probeCodexRemoteCatalog,
} from './model-catalog-codex.ts'
import { buildLocalSpawnPath, resolveLocalBinary } from './side-chat-engines.ts'

export {
  CODEX_REMOTE_CATALOG_SCRIPT,
  parseAgyModels,
  parseClaudeInitializeModels,
  parseCodexCatalogModels,
  parseCodexConfigCatalogPath,
  parsePiModels,
  sortEfforts,
}

export const CATALOG_SUCCESS_TTL_MS = 10 * 60 * 1000
export const CATALOG_MISS_TTL_MS = 30 * 1000
const CATALOG_PROBE_TIMEOUT_S = 15

export type CatalogLookupResult = {
  models: HerdrModelChoice[]
  activeConfigModel?: string
  error?: string
}

export type HerdrModelCatalogOptions = {
  client: Pick<HerdrClient, 'machineExec'>
  listLocalVelaModels?: () => Promise<HerdrModelChoice[]>
  successTtlMs?: number
  missTtlMs?: number
  timeoutSec?: number
  now?: () => number
  resolveBinary?: (command: string) => string | null
  buildSpawnPath?: (binaryPath: string) => string
  localEnv?: Record<string, string | undefined>
  localHomeDir?: string
}

export class HerdrModelCatalog {
  private readonly opts: HerdrModelCatalogOptions
  private readonly cache = new Map<
    string,
    { result: CatalogLookupResult; expiresAtMs: number }
  >()
  private readonly inFlight = new Map<string, Promise<CatalogLookupResult>>()
  private readonly keyGen = new Map<string, number>()
  private clearGen = 0

  constructor(options: HerdrModelCatalogOptions) {
    this.opts = options
  }

  private now(): number {
    return (this.opts.now ?? Date.now)()
  }

  async get(
    machine: string | null,
    via: HerdrModelVia,
    refresh = false,
  ): Promise<CatalogLookupResult> {
    const key = `${machine ?? ''}\0${via}`
    if (!refresh) {
      const cached = this.cache.get(key)
      if (cached && cached.expiresAtMs > this.now()) return cached.result
      const pending = this.inFlight.get(key)
      if (pending) return pending
    }

    const nextKeyGen = (this.keyGen.get(key) ?? 0) + 1
    this.keyGen.set(key, nextKeyGen)
    const startClearGen = this.clearGen

    const promise = this.probe(machine, via).then((result) => {
      if (
        this.clearGen === startClearGen &&
        this.keyGen.get(key) === nextKeyGen
      ) {
        const ttl =
          result.models.length > 0 && !result.error
            ? (this.opts.successTtlMs ?? CATALOG_SUCCESS_TTL_MS)
            : (this.opts.missTtlMs ?? CATALOG_MISS_TTL_MS)
        this.cache.set(key, { result, expiresAtMs: this.now() + ttl })
      }
      return result
    })

    if (!refresh) {
      this.inFlight.set(key, promise)
      void promise.finally(() => {
        if (this.inFlight.get(key) === promise) this.inFlight.delete(key)
      })
    }
    return promise
  }

  clear(): void {
    this.clearGen++
    this.keyGen.clear()
    this.cache.clear()
    this.inFlight.clear()
  }

  private async probe(
    machine: string | null,
    via: HerdrModelVia,
  ): Promise<CatalogLookupResult> {
    const adapter = requireHerdrEngineAdapter(via)
    const spec = adapter.model.catalog
    const timeoutSec = this.opts.timeoutSec ?? CATALOG_PROBE_TIMEOUT_S
    const localEnv = this.opts.localEnv ?? process.env
    if (spec.kind === 'codex-files') {
      return machine === null
        ? probeCodexLocalCatalog({
            localEnv,
            localHomeDir: this.opts.localHomeDir ?? homedir(),
            parseModels: parseCodexCatalogModels,
          })
        : probeCodexRemoteCatalog({
            client: this.opts.client,
            machine,
            timeoutSec,
            parseModels: parseCodexCatalogModels,
          })
    }

    if (
      spec.preferLocalCallback &&
      machine === null &&
      this.opts.listLocalVelaModels
    ) {
      try {
        const models = await this.opts.listLocalVelaModels()
        return models.length > 0
          ? { models }
          : { models: [], error: `No models returned by ${via}.` }
      } catch (error) {
        return {
          models: [],
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }

    const argv = [...spec.argv]
    const env: Record<string, string> = {}
    if (machine === null) {
      const resolved = (
        this.opts.resolveBinary ?? ((c) => resolveLocalBinary(c))
      )(argv[0]!)
      if (resolved) {
        argv[0] = resolved
        env.PATH = (
          this.opts.buildSpawnPath ?? ((b) => buildLocalSpawnPath(b))
        )(resolved)
      }
      const configVal = localEnv[adapter.cli.configEnvVar]?.trim()
      if (configVal) env[adapter.cli.configEnvVar] = configVal
    }

    try {
      const res = await this.opts.client.machineExec({
        ...(machine !== null ? { on: machine } : {}),
        argv,
        ...(Object.keys(env).length > 0 ? { env } : {}),
        ...(spec.stdin !== undefined ? { input: spec.stdin } : {}),
        timeout: timeoutSec,
      })
      if (res.timed_out) {
        return { models: [], error: `Timed out discovering ${via} models.` }
      }
      const models = spec.parseModels(res.stdout)
      if (models.length > 0) return { models }
      if (res.code !== 0) {
        const detail = res.stderr.trim().split('\n')[0]?.trim()
        return {
          models: [],
          error: detail || `Failed to list ${via} models (exit ${res.code}).`,
        }
      }
      return { models: [], error: `No models returned by ${via}.` }
    } catch (error) {
      return {
        models: [],
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }
}
