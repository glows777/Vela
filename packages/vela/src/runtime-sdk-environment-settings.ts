import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { readRawConfigFile, updateConfigFile } from './config/index.ts'
import type { VelaDatabase } from './db/index.ts'
import { createRuntimeSessionToolRegistry } from './driver/runtime-tools.ts'
import { SkillLoader } from './driver/skills/loader.ts'
import { loadMcpServers, parseServers } from './mcp/config.ts'
import { restrictedAllow } from './runtime/docker/adapter.ts'
import {
  describeDockerCredentials,
  ownerDockerEnv,
} from './runtime/docker/credentials.ts'
import { validateImage } from './runtime/docker/lifecycle.ts'
import { parseEnvironmentSpec } from './runtime/environment-types.ts'
import type { MemoryRegistry } from './runtime/memory/index.ts'
import type { VelaRuntimeEngine } from './runtime/runtime.ts'
import type {
  CreateRuntimeOptions,
  OwnerEnvironment,
  VelaRuntime,
} from './runtime-sdk-types.ts'
import { isPlainObject } from './shared/interpolate.ts'
import { silentLogger } from './shared/logger.ts'

function ownerFiles(dir: string) {
  return lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()
    ? readdirSync(dir, { withFileTypes: true })
    : []
}

function catalogSkills(root: string) {
  // Named sandbox skills come from the owner's skills directory.
  const paths: string[] = []
  for (const entry of ownerFiles(root)) {
    if (entry.isFile() && entry.name.endsWith('.md'))
      paths.push(join(root, entry.name))
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const path = join(root, entry.name, 'SKILL.md')
    if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) paths.push(path)
  }
  return new SkillLoader(paths).load()
}

function definitions(raw: Record<string, unknown>) {
  return isPlainObject(raw.environments) ? raw.environments : {}
}

// The owner connection must refuse new references while Docker is removing an
// immutable instance. TEMP triggers cover store writes, inherited locations and
// wake-driven unarchiving without locking unrelated environments or changing the
// database on disk. They exist only while a container deletion is in flight.
function protectEnvironmentReferences(db: VelaDatabase, name: string) {
  const sessionEnvironment =
    "(SELECT json_extract(location_json, '$.environment') FROM sessions WHERE id = NEW.session_id)"
  const references = [
    [
      'worktrees',
      'environment,status',
      "CASE WHEN NEW.status='active' THEN NEW.environment END",
    ],
    [
      'projects',
      'default_location_json',
      "json_extract(NEW.default_location_json, '$.environment')",
    ],
    [
      'sessions',
      'location_json, archived',
      "CASE WHEN NEW.archived = 0 THEN json_extract(NEW.location_json, '$.environment') END",
    ],
    [
      'runs',
      'session_id, status',
      `CASE WHEN NEW.status IN ('queued','running') THEN ${sessionEnvironment} END`,
    ],
    [
      'background_jobs',
      'session_id, location_json, status',
      `CASE WHEN NEW.status = 'running' THEN COALESCE(json_extract(NEW.location_json, '$.environment'), ${sessionEnvironment}) END`,
    ],
  ] as const
  const triggers = references.flatMap(([table, columns, location]) =>
    [
      ['insert', 'INSERT'],
      ['update', `UPDATE OF ${columns}`],
    ].map(([event, sql]) => ({
      name: `vela_deleting_${table}_${event}`,
      table,
      sql,
      location,
    })),
  )
  db.transaction(() => {
    db.exec(
      'CREATE TEMP TABLE IF NOT EXISTS deleting_environments(name TEXT PRIMARY KEY)',
    )
    for (const trigger of triggers) {
      db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS ${trigger.name} BEFORE ${trigger.sql} ON main.${trigger.table}
        WHEN ${trigger.location} IN (SELECT name FROM deleting_environments)
        BEGIN SELECT RAISE(ABORT, 'Environment is being deleted; retry after deletion completes'); END`)
    }
    db.run('INSERT INTO temp.deleting_environments(name) VALUES (?)', name)
  })
  return () =>
    db.transaction(() => {
      db.run('DELETE FROM temp.deleting_environments WHERE name = ?', name)
      if (db.get('SELECT 1 FROM temp.deleting_environments LIMIT 1')) return
      for (const trigger of triggers)
        db.exec(`DROP TRIGGER temp.${trigger.name}`)
      db.exec('DROP TABLE temp.deleting_environments')
    })
}

export function createEnvironmentSettings(
  engine: VelaRuntimeEngine,
  memory: MemoryRegistry,
  options: CreateRuntimeOptions,
): VelaRuntime['environments'] {
  const { db, environments, agentDir } = engine
  const hostEnv = options.hostEnv ?? {}
  function assertNamed(name: string) {
    if (typeof name !== 'string' || !name.trim() || name === 'local')
      throw Error('Select a named Docker environment; local is built in')
  }
  function active(name: string) {
    const runs = db.all<{ id: string; sessionId: string }>(
      `SELECT r.id, s.id AS sessionId FROM runs r JOIN sessions s ON s.id = r.session_id
      WHERE r.status IN ('queued','running') AND json_extract(s.location_json, '$.environment') = ?`,
      name,
    )
    const jobs = db.all<{ id: string; sessionId: string }>(
      `SELECT j.id, s.id AS sessionId FROM background_jobs j JOIN sessions s ON s.id = j.session_id
      WHERE j.status = 'running' AND COALESCE(json_extract(j.location_json, '$.environment'), json_extract(s.location_json, '$.environment')) = ?`,
      name,
    )
    return { runs, jobs }
  }
  function workMessage(name: string, work: ReturnType<typeof active>) {
    return `Environment "${name}" has active work (${work.runs.length} runs, ${work.jobs.length} background jobs)`
  }
  async function guard(name: string, force?: boolean) {
    const work = active(name)
    if (!work.runs.length && !work.jobs.length) return
    if (force !== true)
      throw Error(
        `${workMessage(name, work)}. Wait for completion or retry with force: true.`,
      )
    for (const { id, sessionId } of work.runs) {
      await engine.stopSession(
        sessionId,
        'Environment restarted by owner',
        { expectedRunId: id },
        true,
      )
    }
    // Stopping a run may finish or promote a command; take a fresh inventory after it drains.
    for (const sessionId of new Set(
      active(name).jobs.map((job) => job.sessionId),
    )) {
      engine.backgroundJobs.interruptEnvironmentJobs(sessionId, name)
    }
    const remaining = active(name)
    if (remaining.runs.length || remaining.jobs.length)
      throw Error(workMessage(name, remaining))
  }
  function assertUnreferenced(name: string) {
    for (const [kind, query] of [
      [
        'project',
        "SELECT id FROM projects WHERE json_extract(default_location_json,'$.environment') = ? LIMIT 1",
      ],
      [
        'session',
        "SELECT id FROM sessions WHERE archived = 0 AND json_extract(location_json,'$.environment') = ? LIMIT 1",
      ],
    ] as const) {
      const row = db.get<{ id: string }>(query, name)
      if (row)
        throw Error(
          `Rebind ${kind} "${row.id}" before deleting environment "${name}"`,
        )
    }
    const checkout = db.get<{ id: string }>(
      `SELECT id FROM worktrees WHERE environment=? AND (status!='archived' OR json_type(meta_json,'$.removal')='object' OR (json_extract(meta_json,'$.standalone')=1 AND json_extract(meta_json,'$.removed') IS NULL AND json_extract(meta_json,'$.supersededBy') IS NULL)) LIMIT 1`,
      name,
    )
    if (checkout)
      throw Error(
        `Remove worktree ${checkout.id} before deleting environment ${name}`,
      )
    const work = active(name)
    if (work.runs.length || work.jobs.length)
      throw Error(workMessage(name, work))
  }
  function ownerDefinition(name: string) {
    const raw = definitions(readRawConfigFile(agentDir))
    const stored = Object.hasOwn(raw, name) ? raw[name] : undefined
    if (options.environments) {
      const configured = environments.ownerDefinitions()[name]
      if (
        isPlainObject(configured) &&
        Object.hasOwn(configured, 'credentials') &&
        !isDeepStrictEqual(
          configured.credentials,
          isPlainObject(stored) ? stored.credentials : undefined,
        )
      ) {
        throw Error(
          'The supplied registry has different credentials. Reconcile them in the owner configuration first.',
        )
      }
    }
    return stored
  }
  function publish(name: string, previous: unknown, next?: unknown) {
    updateConfigFile(agentDir, (config) => {
      const all = { ...definitions(config) }
      if (
        !isDeepStrictEqual(
          Object.hasOwn(all, name) ? all[name] : undefined,
          previous,
        )
      )
        throw Error(
          `Environment "${name}" changed on disk; reload and try again`,
        )
      if (next === undefined) {
        assertUnreferenced(name)
        delete all[name]
      } else return { ...config, environments: { ...all, [name]: next } }
      return { ...config, environments: all }
    })
  }
  return {
    list: async () => {
      const list: OwnerEnvironment[] = [
        { name: 'local', definition: null, credentials: [] },
      ]
      const raw =
        options.environments || options.ephemeral
          ? environments.ownerDefinitions()
          : definitions(readRawConfigFile(agentDir))
      for (const [name, entry] of Object.entries(raw)) {
        if (name === 'local') continue
        const { type, image, policy } = parseEnvironmentSpec(name, entry)
        const { credentials, ...rest } = policy
        list.push({
          name,
          definition: { type, image, ...rest },
          credentials: describeDockerCredentials(
            credentials,
            policy.network,
            name,
            hostEnv,
          ),
        })
      }
      return list
    },
    save: async (name, definition, opts) => {
      assertNamed(name)
      if (options.ephemeral)
        throw Error('Settings cannot be modified on an ephemeral runtime')
      if (!isPlainObject(definition))
        throw Error('Enter an environment definition')
      if (Object.hasOwn(definition, 'credentials'))
        throw Error(
          'Environment credentials can only be edited in owner config.json',
        )
      const previous = ownerDefinition(name)
      const next = {
        ...definition,
        ...(isPlainObject(previous) && Object.hasOwn(previous, 'credentials')
          ? { credentials: previous.credentials }
          : {}),
      }
      const { image, policy } = parseEnvironmentSpec(name, next)
      validateImage(image)
      const credentials = describeDockerCredentials(
        policy.credentials,
        policy.network,
        name,
        hostEnv,
      )
      restrictedAllow(
        {
          name,
          dataDir: agentDir,
          image,
          network: policy.network,
          allow: policy.allow,
        },
        credentials,
      )
      ownerDockerEnv(policy, hostEnv)
      return engine.admission.withEnvironmentPaused(name, () =>
        environments.applyOwnerChange(name, 'save', {
          next,
          publish: () => publish(name, previous, next),
          beforeReplace: () => guard(name, opts?.force),
        }),
      )
    },
    delete: async (name) => {
      assertNamed(name)
      if (options.ephemeral)
        throw Error('Settings cannot be modified on an ephemeral runtime')
      const previous = ownerDefinition(name)
      if (previous === undefined)
        throw Error(`Unknown owner environment "${name}"`)
      if (isPlainObject(previous) && Object.hasOwn(previous, 'credentials'))
        throw Error(
          'Remove credentials in owner config.json before deleting this environment',
        )
      return engine.admission.withEnvironmentPaused(name, async () => {
        assertUnreferenced(name)
        let release: (() => void) | undefined
        try {
          await environments.applyOwnerChange(name, 'delete', {
            checkReferences: () => {
              assertUnreferenced(name)
              release ??= protectEnvironmentReferences(db, name)
            },
            publish: () => publish(name, previous),
          })
        } finally {
          release?.()
        }
      })
    },
    restart: async (name, opts) => {
      assertNamed(name)
      if (!environments.has(name))
        throw Error(`Unknown owner environment "${name}"`)
      return engine.admission.withEnvironmentPaused(name, async () => {
        await guard(name, opts?.force)
        await environments.applyOwnerChange(name, 'restart')
      })
    },
    catalog: async () => {
      const loaded = loadMcpServers({
        agentDir,
        projectDir: agentDir,
        trusted: false,
        env: hostEnv,
        skipUserConfig: options.ephemeral,
      })
      const mcp = parseServers(loaded.servers, loaded.sources, {
        allowDisabledUrlTemplates: true,
      })
      const failures = [...loaded.errors, ...mcp.errors]
      if (failures.length) {
        // Validation details may contain owner configuration. Return only server names.
        const names = new Set<string>()
        for (const failure of failures) {
          const name = /^MCP server "([A-Za-z0-9_-]+)"/.exec(failure)?.[1]
          if (name) names.add(name)
        }
        throw Error(
          `Invalid owner MCP configuration${names.size ? ` for ${[...names].join(', ')}` : ''}. Check the mcpServers definitions in config.json and their host variable references.`,
        )
      }
      const store = memory.global(agentDir)
      const tools = createRuntimeSessionToolRegistry({
        agentDir,
        cwd: agentDir,
        spillDir: agentDir,
        logger: options.logger ?? silentLogger,
        memoryGlobal: store,
        memoryLocal: () => store,
        offline: options.offline,
        runtimeToolDeps: {
          db,
          blobs: engine.blobs,
          timers: engine.timers,
          subscriptions: engine.subscriptions,
          eventBus: engine.eventBus,
          scheduleSession: (id) => engine.scheduleSession(id),
          getRunContext: () => undefined,
        },
      })
      return {
        skills: (options.skills ?? catalogSkills(join(agentDir, 'skills'))).map(
          ({ name, description }) => ({ name, description }),
        ),
        prompts: (
          options.promptTemplates ??
          ownerFiles(join(agentDir, 'prompts'))
            .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
            .map((entry) => ({ name: entry.name.slice(0, -3) }))
        ).map(({ name }) => ({ name })),
        mcp: mcp.entries.map(({ name, config }) => ({
          name,
          transport:
            'command' in config
              ? 'stdio'
              : config.type === 'sse'
                ? 'sse'
                : 'http',
        })),
        builtinTools: tools.getAllTools().map(({ name }) => ({ name })),
      }
    },
  }
}
