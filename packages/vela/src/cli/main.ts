#!/usr/bin/env node

import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import { cliSessions } from '../daemon/cli-sessions.ts'
import { registerBuiltinExtensionHostModules } from '../daemon/extension-host.ts'
import {
  getDaemonStatus,
  startDaemon,
  startDaemonServer,
  stopDaemon,
} from '../daemon/index.ts'
import { installationStatus } from '../daemon/installation-registry.ts'
import { resolveDaemonPaths } from '../daemon/paths.ts'
import { STARTUP_FAILURE } from '../daemon/probe.ts'
import { getAppVersion } from '../daemon/protocol.ts'
import { newSessionId, resolveModel } from '../driver/diagnostics.ts'
import type { ImageContent } from '../driver/index.ts'
import { desktopDaemonCommand } from '../shared/desktop-installation.ts'
import { isReleaseProject, selectEnvironment } from '../shared/environment.ts'
import { formatContextFileList } from './context-display.ts'
import { transferInstallation } from './daemon-transfer.ts'
import { errorMessage } from './error.ts'
import { readAttachments } from './files.ts'
import { redirectConsoleToStderr, writeStdout } from './json-event.ts'
import { createConsoleLogger, createInteractiveLogger } from './logger.ts'
import { installationId } from './login.ts'
import { runPrintMode } from './print-mode.ts'
import {
  buildCliSessionOverride,
  CliSessionClient,
  createCliSession,
  openCliRuntime,
  pickTransientEnv,
} from './runtime-client.ts'
import {
  type CliArgs,
  DAEMON_HELP,
  formatModelList,
  HELP,
  packageVersion,
  parseArgs,
  RetiredCommandError,
  resolveTrust,
  SESSIONS_HELP,
  USAGE,
} from './setup.ts'

// Forge ships one unpacked CLI module and its adjacent Photon WASM. A preview
// worker in that bundle must stop here before argument parsing or daemon startup.
if (parentPort && workerData === 'vela-image-preview') {
  await import('../shared/images/preview-worker.ts')
  await once(parentPort, 'close')
  process.exit(0)
}

const usageError = (message: string): never => {
  console.error(message)
  console.error(USAGE)
  process.exit(2)
}

let args: CliArgs
try {
  args = parseArgs(process.argv.slice(2))
} catch (error) {
  if (error instanceof RetiredCommandError) {
    console.error(error.message)
    process.exit(error.exitCode)
  }
  usageError(error instanceof Error ? error.message : String(error))
  throw error
}

const env = process.env
if (args.projectHelp) {
  process.stdout.write(args.projectHelp)
  process.exit(0)
}
if (args.project) {
  if (args.project.json) redirectConsoleToStderr()
  const { runProjectCommand } = await import('./project/command.ts')
  const projectAgentDir = (() => {
    const home = homedir()
    const raw = args.agentDir?.trim() || env.VELA_DIR?.trim()
    if (raw) return resolve(raw.replace(/^~(?=[/\\]|$)/, () => home))
    try {
      return selectEnvironment(env).agentDir
    } catch {
      return join(home, '.vela')
    }
  })()
  process.exit(
    await runProjectCommand({
      command: args.project,
      agentDir: projectAgentDir,
      cwd: process.cwd(),
      hostEnv: env,
    }),
  )
}
const environment = (() => {
  try {
    const selected = selectEnvironment(env, args.agentDir)
    if (!args.update) resolveDaemonPaths(selected.agentDir, undefined, env)
    return selected
  } catch (error) {
    console.error(errorMessage(error))
    process.exit(1)
  }
})()
if (args.update) {
  const { cliUpdate } = await import('./update.ts')
  process.exit(await cliUpdate(args.update === 'check'))
}
if (args.help || args.version) {
  process.stdout.write(args.help ? HELP : `${packageVersion()}\n`)
  process.exit(0)
}
if (args.daemonHelp) {
  process.stdout.write(DAEMON_HELP)
  process.exit(0)
}
if (args.sessionsHelp) {
  process.stdout.write(SESSIONS_HELP)
  process.exit(0)
}

const cwd = process.cwd()
const { agentDir } = environment
registerBuiltinExtensionHostModules({ startDaemonServer })

if (args.daemon) {
  const logger = createConsoleLogger({
    debug: env.VELA_DEBUG === '1',
    stderr: true,
  })
  if (args.daemon === 'run') {
    let resolveClosed!: () => void
    let closedReason = 'dispose'
    const closed = new Promise<void>((resolvePromise) => {
      resolveClosed = resolvePromise
    })
    try {
      await startDaemonServer({
        agentDir,
        hostEnv: env,
        logger,
        onClosed: (reason) => {
          closedReason = reason
          resolveClosed()
        },
      })
      await closed
      process.exit(closedReason === 'shutdown_timeout' ? 1 : 0)
    } catch (error) {
      console.error(
        `${STARTUP_FAILURE} with Vela ${getAppVersion()} (${process.argv[1] ?? process.execPath}): ${errorMessage(error)}`,
      )
      process.exit(1)
    }
  }
  if (args.daemon === 'transfer') {
    try {
      const target = await transferInstallation(
        resolveDaemonPaths(agentDir).agentDir,
        (await import('../updates/coordinator.ts')).runUpdate,
      )
      await writeStdout(
        `Vela daemon owner: ${target.kind} ${target.root} (core ${target.version})\n`,
      )
      process.exit(0)
    } catch (error) {
      console.error(errorMessage(error))
      process.exit(1)
    }
  }
  if (args.daemon === 'start') {
    const hello = await startDaemon({
      agentDir,
      hostEnv: env,
      daemonCommand: desktopDaemonCommand(),
    }).catch((error: unknown) => {
      // The launcher's error already carries the daemon's own startup message (bad config, etc.)
      console.error(errorMessage(error))
      process.exit(1)
    })
    await writeStdout(
      `Vela daemon running (pid ${hello.pid}, socket ${hello.socketPath})\n`,
    )
    process.exit(0)
  }
  if (args.daemon === 'stop') {
    const stopped = await stopDaemon({ agentDir, hostEnv: env })
    await writeStdout(
      stopped ? 'Vela daemon stopped\n' : 'Vela daemon is not running\n',
    )
    process.exit(0)
  }
  const status = await getDaemonStatus({ agentDir, hostEnv: env }).catch(
    (error: unknown) => {
      console.error(errorMessage(error))
      process.exit(1)
    },
  )
  await writeStdout(
    `Environment: ${environment.name}\nDirectory: ${status.agentDir}\nCommand core: ${getAppVersion()}\n${installationStatus(status.agentDir)}`,
  )
  if (status.running) {
    await writeStdout(
      `Vela daemon running (pid ${status.pid}, version ${status.appVersion}, socket ${status.socketPath})\n`,
    )
    await writeStdout(`Service build: ${status.build ?? status.appVersion}\n`)
    if (status.channels?.length) {
      const summary = status.channels
        .map(
          (ch) =>
            `${ch.name}:${ch.connected ? 'connected' : ch.enabled ? 'disconnected' : 'disabled'}${ch.error ? ` (${ch.error})` : ''}`,
        )
        .join(', ')
      await writeStdout(`Channels: ${summary}\n`)
    }
    if (status.webhooks?.enabled) {
      const endpoints = status.webhooks.endpoints?.length
        ? ` [${status.webhooks.endpoints.join(', ')}]`
        : ''
      const state = status.webhooks.listening
        ? `listening on 127.0.0.1:${status.webhooks.port}${endpoints}`
        : `error${status.webhooks.error ? ` (${status.webhooks.error})` : ''}`
      await writeStdout(`Webhooks: ${state}\n`)
    }
  } else {
    await writeStdout(`Vela daemon stopped (socket ${status.socketPath})\n`)
  }
  process.exit(0)
}

if (args.setupTarget === 'hooks') {
  const { hooksSetup } = await import('./setup-hooks.ts')
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY)
  process.exit(
    await hooksSetup({
      interactive,
      yes: args.setupHooksYes,
      dryRun: args.setupHooksDryRun,
      remove: args.setupHooksRemove,
      claudeSettingsPath: args.setupClaudeSettingsPath,
      codexHooksPath: args.setupCodexHooksPath,
    }),
  )
}

if (args.setupTarget === 'github') {
  const { githubSetup } = await import('./github-setup.ts')
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY)
  const input = interactive
    ? (await import('./tui/setup-input.ts')).setupInput
    : undefined
  process.exit(
    await githubSetup({
      agentDir,
      repositories: args.setupRepositories ?? [],
      url: args.setupUrl,
      interactive,
      input,
    }),
  )
}

if (args.sessions) {
  if (args.sessions.json) redirectConsoleToStderr()
  const { runSessionsCommand } = await import('./sessions-command.ts')
  const logger = createConsoleLogger({
    debug: env.VELA_DEBUG === '1',
    stderr: true,
  })
  process.exit(
    await runSessionsCommand({
      command: args.sessions,
      agentDir,
      cwd,
      hostEnv: env,
      logger,
    }),
  )
}

const mode: 'interactive' | 'print' | 'json' =
  args.mode === 'json'
    ? 'json'
    : args.print ||
        args.mode === 'text' ||
        !process.stdin.isTTY ||
        !process.stdout.isTTY
      ? 'print'
      : 'interactive'

if (args.setup && mode !== 'interactive')
  usageError('vela setup requires an interactive terminal')
if (mode !== 'interactive') redirectConsoleToStderr()
if (args.export && (args.messages.length > 1 || args.mode || args.print))
  usageError('--export takes a session and an optional output path only')
if (mode !== 'interactive' && args.resume)
  usageError(
    '-r works only in interactive mode; in print / json mode use --session <id> or -c',
  )

const messages = args.export
  ? [...args.messages]
  : args.messages.filter((arg) => !arg.startsWith('@'))
let attachments: { text: string; images: ImageContent[] } = {
  text: '',
  images: [],
}
if (!args.listModels && !args.export) {
  try {
    attachments = await readAttachments(
      args.messages
        .filter((arg) => arg.startsWith('@'))
        .map((arg) => arg.slice(1)),
    )
  } catch (error) {
    console.error(errorMessage(error))
    process.exit(1)
  }
}
if (
  messages[0]?.trimStart().startsWith('/') &&
  (attachments.text || attachments.images.length)
) {
  console.error('[attachments] Attachments are ignored by slash commands')
  attachments = { text: '', images: [] }
}
if ((mode === 'print' || mode === 'json') && !args.listModels && !args.export) {
  const piped = process.stdin.isTTY ? '' : (await readStdin()).trim()
  if (piped) messages[0] = messages[0] ? `${piped}\n\n${messages[0]}` : piped
  if (!messages.length && !attachments.text && !attachments.images.length)
    usageError('No prompt: pass one on the command line or via stdin')
}
if (attachments.text || attachments.images.length)
  messages[0] = [attachments.text, messages[0]].filter(Boolean).join('\n\n')

function cliErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (
    message.startsWith('No model selected') ||
    message.startsWith('No model configured')
  ) {
    try {
      resolveModel(undefined, { providers: {} })
    } catch (resolutionError) {
      return resolutionError instanceof Error
        ? resolutionError.message.replace(
            'No model available.',
            'No model available. Run vela setup;',
          )
        : String(resolutionError)
    }
  }
  if (message.startsWith('No model available.'))
    return message.replace(
      'No model available.',
      'No model available. Run vela setup;',
    )
  return message
}

const interactiveLogger =
  mode === 'interactive' && !args.listModels
    ? createInteractiveLogger({
        debugLog:
          env.VELA_DEBUG === '1' ? join(agentDir, 'debug.log') : undefined,
      })
    : undefined
const logger =
  interactiveLogger?.logger ??
  createConsoleLogger({ debug: env.VELA_DEBUG === '1', stderr: true })

let runtime: Awaited<ReturnType<typeof openCliRuntime>> | undefined
let activeSessionId: string | undefined
let probeSessionId: string | undefined
let clearSessionOverrides: (() => Promise<void>) | undefined
let disconnectListener: ((error: Error) => void) | undefined
let signalCode: number | undefined
const exit = async (code: number): Promise<never> => {
  if (probeSessionId && runtime) {
    const id = probeSessionId
    probeSessionId = undefined
    await runtime.sessions.delete(id).catch(() => {})
  }
  await clearSessionOverrides?.().catch(() => {})
  await runtime?.dispose().catch(() => {})
  process.exit(signalCode ?? code)
}

try {
  runtime = await openCliRuntime({
    agentDir,
    hostEnv: env,
    noSession: args.noSession,
    logger,
    onDisconnect: (err) => disconnectListener?.(err),
  })

  if (mode !== 'interactive') {
    const signals: [NodeJS.Signals, number][] = [
      ['SIGINT', 130],
      ['SIGTERM', 143],
      ...(process.platform === 'win32'
        ? []
        : ([['SIGHUP', 129]] as [NodeJS.Signals, number][])),
    ]
    for (const [signal, code] of signals)
      process.on(signal, () => {
        if (signalCode !== undefined) process.exit(code)
        signalCode = code
        if (activeSessionId && runtime) {
          void runtime
            .stop(activeSessionId, signal)
            .catch(() => {})
            .finally(() => exit(code))
        } else {
          void exit(code)
        }
      })
  }
  const transientEnv = pickTransientEnv(env)
  if (args.listModels) {
    await runtime.ready().catch(() => {})
    let extensionErrors = await runtime.extensionErrors()
    if (args.extensions.length > 0 || args.noExtensions) {
      const probeId = `list-models-${newSessionId()}`
      probeSessionId = probeId
      await createCliSession(runtime, probeId, cwd)
      const resolvedExts = args.extensions.map((ext) =>
        /^[+-]?builtin:/.test(ext) ? ext : resolve(cwd, ext),
      )
      try {
        await runtime.sessions.configure(probeId, {
          cwd,
          ...(Object.keys(transientEnv).length > 0
            ? { env: transientEnv }
            : {}),
          extensions: resolvedExts,
          noExtensions: args.noExtensions,
        })
        const snap = await runtime.sessions.inspect(probeId, {
          includeEntries: false,
        })
        extensionErrors = snap.extensionErrors
      } finally {
        probeSessionId = undefined
        await runtime.sessions.delete(probeId).catch(() => {})
      }
    }
    const models = await runtime.models({
      ...(Object.keys(transientEnv).length > 0 ? { env: transientEnv } : {}),
    })
    const list = formatModelList(
      models,
      args.listModels === true ? undefined : args.listModels,
    )
    if (!extensionErrors.length) {
      await writeStdout(list)
      await exit(0)
    }
    for (const err of extensionErrors) {
      console.error(err)
    }
    await writeStdout(list)
    console.error(
      `${extensionErrors.length} extension(s) failed to load; the list above may be incomplete`,
    )
    await exit(1)
  }

  if (args.export) {
    if (args.noSession) {
      console.error('[export] --export cannot be used with --no-session')
      await exit(1)
    }
    try {
      const output = args.messages[0]
      const written = await runtime.sessions.export(
        args.export,
        output?.endsWith('.jsonl') ? 'jsonl' : 'html',
        output,
        cwd,
      )
      console.error(`Exported to ${written}`)
      await exit(0)
    } catch (error) {
      console.error(
        `[export] ${error instanceof Error ? error.message : error}`,
      )
      await exit(1)
    }
  }

  // Interactive trust can persist a decision before the TUI opens the target.
  if (mode === 'interactive') {
    if (args.session) await cliSessions(runtime).check(args.session, true)
    if (args.fork) await cliSessions(runtime).check(args.fork)
  }

  const trust = await resolveTrust({
    cwd,
    agentDir,
    approve: args.approve,
    interactive: mode === 'interactive',
    noSession: args.noSession,
    trust: runtime.trust,
  })
  if (trust.warning) console.error(trust.warning)

  const offline = ['1', 'true', 'yes'].includes(
    (env.VELA_OFFLINE ?? '').toLowerCase(),
  )
  const configuredSessionIds = new Set<string>()
  let cliOverride = buildCliSessionOverride(args, env, cwd, args.approve)
  clearSessionOverrides = async () => {
    if (!runtime || args.noSession) {
      return
    }
    for (const sid of configuredSessionIds) {
      await runtime.sessions.configure(sid, {}).catch(() => {})
    }
  }

  let forkedId: string | undefined
  if (args.fork) {
    try {
      await cliSessions(runtime).check(args.fork)
      const cloned = await runtime.sessions.clone(args.fork, {
        sessionId: newSessionId(),
      })
      if (cloned.cancelled || !cloned.sessionId)
        throw new Error('Clone cancelled')
      forkedId = cloned.sessionId
    } catch (error) {
      console.error(`[fork] ${error instanceof Error ? error.message : error}`)
      await exit(1)
    }
  }

  let sessionId = forkedId ?? args.session
  let resume = args.session !== undefined
  if (!sessionId && args.continue) {
    const summaries = await cliSessions(runtime).list(cwd)
    if (summaries[0]) {
      sessionId = summaries[0].id
      resume = true
    }
  }
  if (!sessionId) {
    sessionId = newSessionId()
  }

  if (mode === 'print' || mode === 'json') {
    const existing = await cliSessions(runtime).check(sessionId, true)
    if (!existing) await createCliSession(runtime, sessionId, cwd)
    activeSessionId = sessionId
    const client = new CliSessionClient(runtime, sessionId)
    try {
      await runtime.ready().catch(() => {})
      configuredSessionIds.add(sessionId)
      await client.configure(cliOverride)
      const snap = await client.refresh({ includeEntries: false })
      const line = formatContextFileList(snap.resources.contextFiles, {
        cwd: snap.cwd,
        homeDir: homedir(),
        agentDir,
      })
      if (line) logger.info(`[context] ${line}`)
      if (snap.extensionErrors.length > 0) {
        for (const err of snap.extensionErrors) {
          console.error(err)
        }
      }
      if (!snap.modelInfo) {
        const prefix = env.VELA_RECORD ? '[record]' : '[model]'
        console.error(
          `${prefix} ${cliErrorMessage(snap.modelError ?? 'No model selected')}`,
        )
        await exit(1)
      }
      const code = await runPrintMode({
        runtime,
        session: client,
        messages,
        images: attachments.images,
        mode: mode === 'json' ? 'json' : 'text',
      })
      await exit(code)
    } finally {
      client.dispose()
    }
  } else {
    const { runInteractive } = await import('./interactive.ts')
    const { openReconnectSocket } = await import('./tui-connection.ts')
    const projectConfigPath = join(cwd, '.vela', 'config.json')
    await runInteractive({
      runtime,
      cwd,
      messages,
      images: attachments.images,
      sessionId,
      resume,
      createIfMissing: args.session !== undefined,
      pick: args.resume,
      newSessionId,
      configure: async (target, opts) => {
        try {
          configuredSessionIds.add(target.id)
          const effectiveOverride =
            opts?.startup === false && opts?.resume
              ? {
                  ...cliOverride,
                  model: undefined,
                  thinkingLevel: undefined,
                }
              : cliOverride
          await target.configure(effectiveOverride)
          const snap = await target.refresh()
          if (!snap.modelInfo && !opts?.quiet) {
            console.error(
              `[model] ${cliErrorMessage(snap.modelError ?? 'No model selected')}`,
            )
          }
          return Boolean(snap.modelInfo)
        } catch (error) {
          if (!opts?.quiet) {
            console.error(`[model] ${cliErrorMessage(error)}`)
          }
          return false
        }
      },
      describeError: cliErrorMessage,
      loginOptions: { getDeviceId: () => installationId(agentDir) },
      agentDir,
      offline,
      attachLogger: interactiveLogger?.attach,
      reconnect: args.noSession
        ? undefined
        : openReconnectSocket(agentDir, env),
      registerDisconnectHandler: (handler) => {
        disconnectListener = handler
        return () => {
          if (disconnectListener === handler) disconnectListener = undefined
        }
      },
      setupOnly: args.setup,
      setupTarget: args.setupTarget,
      noSession: args.noSession,
      ...(Object.keys(transientEnv).length > 0
        ? { modelEnv: transientEnv }
        : {}),
      projectSettingsPath:
        !isReleaseProject(cwd) &&
        existsSync(projectConfigPath) &&
        resolve(projectConfigPath) !== resolve(join(agentDir, 'config.json'))
          ? projectConfigPath
          : undefined,
      onConfigured: () => {
        args.model = undefined
        args.thinking = undefined
        cliOverride = buildCliSessionOverride(args, env, cwd, args.approve)
      },
      onExit: async (current) => {
        runtime = current
        await clearSessionOverrides?.().catch(() => {})
        await runtime?.dispose()
      },
    })
    process.exit(0)
  }
} catch (error) {
  const errMsgs: string[] = []
  for (
    let cause: unknown = error;
    cause !== undefined;
    cause = cause instanceof Error ? cause.cause : undefined
  )
    errMsgs.push(errorMessage(cause))
  const rawMsg = errMsgs.join(': ')
  const msg = cliErrorMessage(rawMsg)
  const isConfigError =
    rawMsg.includes('[config]') ||
    rawMsg.includes('is not valid JSON') ||
    /not a valid SQLite database|file is not a database|database disk image is malformed|SQLITE_NOTADB/i.test(
      rawMsg,
    )
  const isToolSelectionError =
    rawMsg.includes('Invalid --tools list') ||
    rawMsg.includes('Unknown tool:') ||
    rawMsg.includes('Unknown tools:') ||
    rawMsg.includes('tool names cannot be mixed') ||
    rawMsg.includes('exact tool names, not patterns') ||
    rawMsg.includes('was renamed to')
  const prefixed =
    isConfigError && !msg.includes('[config]')
      ? `[config] ${msg}`
      : env.VELA_RECORD && msg.startsWith('No model available.')
        ? `[record] ${msg}`
        : msg
  console.error(prefixed)
  await exit(isConfigError || isToolSelectionError ? 2 : 1)
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}
