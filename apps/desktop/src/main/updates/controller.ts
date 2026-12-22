import { type ChildProcess, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { getDaemonStatus } from '@glows777/vela'
import {
  currentDesktopInstallation,
  requireWritableDesktop,
} from '@glows777/vela/internal/shared/desktop-installation'
import { readUpdate } from '@glows777/vela/internal/updates/coordinator'
import { app, BrowserWindow, ipcMain, net, safeStorage, shell } from 'electron'
import {
  type DesktopUpdate,
  SNAPSHOT,
  UPDATE,
  type UpdateAction,
  type WorkerProgress,
} from '../../shared/update.ts'
import { getAppInfo } from '../app-identity.ts'
import { getMainTranslator } from '../i18n.ts'
import {
  filterMainWindows,
  isNotificationHudWindow,
} from '../notification-hud-model.ts'
import { loadPreferences, savePreferences } from '../preferences.ts'
import { activationResult } from './activation.ts'
import {
  createDesktopFeed,
  type DesktopTarget,
  type FeedFetcher,
  pinnedKey,
} from './feed.ts'
import { download } from './installer.ts'
import {
  prepareRestart,
  type Restart,
  readDrafts,
  writeRestart,
} from './restart.ts'

export function setupUpdates(options: {
  show: () => BrowserWindow
  quit: () => Promise<void>
  hostReady: boolean
  agentDir?: string
}) {
  const info = getAppInfo()
  const release = info.name === 'Vela'
  const dir = app.getPath('userData')
  const scope = createHash('sha256')
    .update(JSON.stringify([process.execPath, process.env.VELA_DIR]))
    .digest('hex')
  const pending = join(dir, `restart-${scope}.json`)
  const cache = join(dir, `check-${scope}-${info.version}.json`)
  let current: ReturnType<typeof currentDesktopInstallation>
  let state: DesktopUpdate = {
    version: info.version,
    core: info.sdkVersion,
    disabled: !release,
    automatic: release && loadPreferences(dir).automaticUpdates !== false,
    phase: 'idle',
    message: release
      ? getMainTranslator()('main.updates.idle')
      : getMainTranslator()('main.updates.disabled', { name: info.name }),
  }
  const netFetch: FeedFetcher = async (url, init) => {
    const response = await net.fetch(url, {
      ...init,
      credentials: 'omit',
      bypassCustomProtocolHandlers: true,
    })
    if (/^https:/i.test(url) && /^http:/i.test(response.url)) {
      await response.body?.cancel().catch(() => {})
      throw Error(
        'Refused insecure HTTP redirect while downloading Desktop update.',
      )
    }
    return response
  }
  const { checkDesktopFeed } = createDesktopFeed(pinnedKey, netFetch)
  let worker: ChildProcess | undefined
  let downloadAbort: AbortController | undefined
  let target: DesktopTarget | null = null
  let restoring: Restart | undefined
  let requested = process.argv.includes('--vela-desktop-update')

  function publish(patch: Partial<DesktopUpdate>, open = false) {
    state = { ...state, ...patch }
    for (const win of filterMainWindows(BrowserWindow.getAllWindows())) {
      win.webContents.send(UPDATE, state, open)
    }
  }
  function fail(error: unknown) {
    publish({
      phase: 'failed',
      message: error instanceof Error ? error.message : String(error),
    })
  }
  async function check(automatic = false) {
    if (
      !release ||
      worker ||
      downloadAbort ||
      state.phase === 'checking' ||
      restoring
    )
      return
    if (
      !current ||
      current.version !== info.version ||
      current.coreVersion !== info.sdkVersion
    ) {
      fail(
        'Install the signed Vela DMG or extract the Linux archive to a writable folder before updating.',
      )
      return
    }
    try {
      const saved = existsSync(cache)
        ? JSON.parse(readFileSync(cache, 'utf8'))
        : undefined
      if (
        automatic &&
        saved?.checked > Date.now() - 86400000 &&
        saved.checked <= Date.now()
      ) {
        // A cached hint can reveal a notification, never authorize a download.
        if (typeof saved.target === 'string')
          publish({
            phase: 'available',
            target: saved.target,
            message: getMainTranslator()('main.updates.cachedHint'),
          })
        return
      }
      target = null
      publish({
        phase: 'checking',
        message: getMainTranslator()('main.updates.checking'),
        target: undefined,
        targetCore: undefined,
        digest: undefined,
      })
      target = await checkDesktopFeed({
        currentVersion: state.version,
        platform: process.platform,
        arch: process.arch,
        highestVersion: saved?.target,
        signal: AbortSignal.timeout(30000),
      })
      writeFileSync(
        cache,
        JSON.stringify({ checked: Date.now(), target: target?.version }),
        { mode: 0o600 },
      )
      if (!target)
        return publish({
          phase: 'current',
          message: getMainTranslator()('main.updates.upToDate'),
        })
      publish({
        phase: 'available',
        target: target.version,
        targetCore: target.coreVersion,
        digest: target.sha256,
        message: getMainTranslator()('main.updates.available'),
      })
    } catch (error) {
      fail(error)
    }
  }
  function start(release: DesktopTarget) {
    if (!current) throw Error('Install Vela before updating.')
    if (!options.hostReady)
      throw Error(
        'Restart Vela and reconnect the background service before updating.',
      )
    requireWritableDesktop(current)
    const installation = current
    const abort = new AbortController()
    downloadAbort = abort
    publish({
      phase: 'preparing',
      message: getMainTranslator()('main.updates.downloading'),
    })

    const spawnWorker = (
      stagedDir: string,
      envelopePath: string,
      archivePath: string,
    ) => {
      const cleanupStage = () => {
        rmSync(stagedDir, { recursive: true, force: true })
      }
      const child = spawn(
        installation.executable,
        [
          join(dirname(installation.cli), 'desktop-update.mjs'),
          '--apply',
          release.sha256,
        ],
        {
          cwd: '/',
          env: {
            ...process.env,
            ELECTRON_RUN_AS_NODE: '1',
            VELA_UPDATE_MSG_SWITCHING: getMainTranslator()(
              'main.updates.switchInProgress',
            ),
            VELA_UPDATE_MSG_CANCELLED: getMainTranslator()(
              'main.updates.cancelled',
            ),
            VELA_UPDATE_STAGED_ENVELOPE: envelopePath,
            VELA_UPDATE_STAGED_ARCHIVE: archivePath,
          },
          detached: true,
          stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        },
      )
      worker = child
      let saved = false
      let quitting = false
      let stopListening: (() => void) | undefined
      child.on('message', (message: WorkerProgress) => {
        if ('phase' in message) return publish(message)
        if ('quit' in message) {
          if (!saved || quitting) return
          quitting = true
          void options.quit().catch((error) => {
            quitting = false
            fail(error)
          })
          return
        }
        publish({
          phase: 'switching',
          message: getMainTranslator()('main.updates.savingDrafts'),
        })
        const win = filterMainWindows(BrowserWindow.getAllWindows())[0]
        if (!win) return child.send('blocked')
        const timeout = setTimeout(() => {
          stopListening?.()
          if (child.connected) child.send('blocked')
        }, 15000)
        stopListening = () => {
          clearTimeout(timeout)
          ipcMain.removeListener(SNAPSHOT, save)
        }
        async function save(
          event: Electron.IpcMainEvent,
          data: { drafts?: string },
        ) {
          if (
            event.sender !== win?.webContents ||
            event.senderFrame !== event.sender.mainFrame
          )
            return
          stopListening?.()
          if (typeof data.drafts !== 'string') {
            if (child.connected) child.send('blocked')
            return
          }
          try {
            const { version, coreVersion, sha256 } = release
            const record = await prepareRestart(
              { version, coreVersion, sha256 },
              data.drafts,
              safeStorage,
            )
            if (worker !== child || !child.connected) return
            writeRestart(pending, record)
            saved = true
            child.send('saved')
          } catch {
            if (child.connected) child.send('storage-error')
          }
        }
        ipcMain.on(SNAPSHOT, save)
        win.webContents.send(SNAPSHOT)
      })
      child.once('error', (error) => {
        if (worker === child) worker = undefined
        cleanupStage()
        fail(error)
      })
      child.once('close', () => {
        const isCurrent = worker === child
        if (isCurrent) worker = undefined
        stopListening?.()
        cleanupStage()
        if (saved && !quitting) {
          try {
            rmSync(pending)
          } catch (error) {
            fail(error)
          }
        }
        if (
          isCurrent &&
          state.phase !== 'failed' &&
          state.phase !== 'cancelled'
        )
          fail('Updater stopped. Check service status and retry.')
      })
    }

    // Download the signed metadata and archive through Electron net.fetch so
    // OS-configured HTTP/HTTPS/PAC/SOCKS5 proxies apply; the detached worker
    // independently verifies the Ed25519 signature and SHA-256 before unpacking.
    void (async () => {
      let stagedDir: string | undefined
      try {
        let envelope: unknown
        const verified = await checkDesktopFeed({
          currentVersion: state.version,
          platform: process.platform,
          arch: process.arch,
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]),
          onEnvelope: (value) => {
            envelope = value
          },
        })
        if (!verified || verified.sha256 !== release.sha256 || !envelope) {
          throw Error(
            'Release changed or confirmation was lost. Check for updates again.',
          )
        }
        stagedDir = mkdtempSync(join(dir, '.vela-update-stage-'))
        const envelopePath = join(stagedDir, 'envelope.json')
        const archivePath = join(stagedDir, 'update.tar.gz')
        writeFileSync(envelopePath, JSON.stringify(envelope), { mode: 0o600 })
        await download(
          verified,
          archivePath,
          AbortSignal.any([abort.signal, AbortSignal.timeout(900000)]),
          netFetch,
        )
        abort.signal.throwIfAborted()
        downloadAbort = undefined
        spawnWorker(stagedDir, envelopePath, archivePath)
      } catch (error) {
        if (downloadAbort === abort) downloadAbort = undefined
        if (stagedDir) rmSync(stagedDir, { recursive: true, force: true })
        if (abort.signal.aborted) {
          publish({
            phase: 'cancelled',
            message: getMainTranslator()('main.updates.cancelled'),
          })
          return
        }
        fail(error)
      }
    })()
  }

  function request() {
    requested = options.show().webContents.isLoading()
    void service()
    publish({}, true)
    void check()
  }
  async function service() {
    try {
      const status = await getDaemonStatus({
        agentDir: options.agentDir,
        hostEnv: process.env,
        timeoutMs: 1500,
      })
      const t = getMainTranslator()
      publish({
        service: status.running
          ? [
              status.appVersion ?? t('main.updates.unknownVersion'),
              status.build,
            ]
              .filter(Boolean)
              .join(' · ')
          : t('main.updates.notRunning'),
      })
    } catch (error) {
      publish({ service: String(error) })
    }
  }

  const isMainWindowSender = (sender: Electron.WebContents) => {
    const win = BrowserWindow.fromWebContents(sender)
    return Boolean(win && !isNotificationHudWindow(win))
  }

  ipcMain.handle(SNAPSHOT, async (event) => {
    if (
      !isMainWindowSender(event.sender) ||
      event.senderFrame !== event.sender.mainFrame
    )
      throw Error('Draft recovery requires a Desktop window.')
    if (!restoring || !options.hostReady) return
    try {
      return await readDrafts(restoring, safeStorage)
    } catch {
      throw Error(
        'Could not unlock saved drafts. Unlock secure storage and reopen Vela.',
      )
    }
  })
  ipcMain.handle(UPDATE, async (event, action: UpdateAction) => {
    if (
      !isMainWindowSender(event.sender) ||
      event.senderFrame !== event.sender.mainFrame
    )
      throw Error('Updates require a Desktop window.')
    try {
      if (action === 'check' || (action === 'show' && !target)) request()
      else if (action === 'show') publish({}, true)
      else if (action === 'notes' && target)
        await shell.openExternal(target.notesUrl)
      else if (
        action === 'cancel' &&
        downloadAbort &&
        state.phase === 'preparing'
      )
        downloadAbort.abort()
      else if (
        action === 'cancel' &&
        worker?.connected &&
        ['preparing', 'waiting'].includes(state.phase)
      )
        worker.send('cancel')
      else if (action === 'ready') {
        if (restoring && options.hostReady) {
          const { target } = restoring
          const status = current && readUpdate(current.resources)
          const launched = process.argv.includes(
            `--vela-relaunch=${target.sha256}`,
          )
          rmSync(pending)
          restoring = undefined
          publish(
            {
              phase: 'completed',
              message: activationResult(
                target,
                current,
                status,
                launched,
                info.version === current?.version &&
                  info.sdkVersion === current.coreVersion,
              ),
            },
            true,
          )
        }
      } else if (
        typeof action === 'object' &&
        release &&
        'automatic' in action &&
        typeof action.automatic === 'boolean'
      ) {
        savePreferences({ automaticUpdates: action.automatic }, dir)
        publish({ automatic: action.automatic })
      } else if (
        typeof action === 'object' &&
        'install' in action &&
        !worker &&
        !downloadAbort &&
        target &&
        state.phase === 'available' &&
        action.install === target.sha256
      )
        start(target)
      if (action === 'status' || action === 'show') void service()
      if (action === 'status' && requested) {
        requested = false
        publish({}, true)
      }
    } catch (error) {
      fail(error)
    }
    return state
  })
  try {
    current =
      release && app.isPackaged ? currentDesktopInstallation() : undefined
  } catch (error) {
    fail(error)
  }
  if (release && existsSync(pending)) {
    try {
      restoring = JSON.parse(readFileSync(pending, 'utf8'))
      if (!options.hostReady)
        fail(
          'Desktop restarted but the service is unavailable. Reopen Vela to restore your drafts.',
        )
    } catch {
      fail('Cannot read the saved restart file. Keep your user data and retry.')
    }
    requested = true
  } else if (requested) void check()
  else if (current && state.automatic && net.isOnline()) void check(true)
  function refreshLocale() {
    const t = getMainTranslator()
    if (state.phase === 'idle') {
      publish({
        message: release
          ? t('main.updates.idle')
          : t('main.updates.disabled', { name: info.name }),
      })
    } else if (state.phase === 'current') {
      publish({ message: t('main.updates.upToDate') })
    } else if (state.phase === 'available') {
      publish({
        message: target
          ? t('main.updates.available')
          : t('main.updates.cachedHint'),
      })
    } else if (state.phase === 'cancelled') {
      publish({ message: t('main.updates.cancelled') })
    }
    if (state.service) void service()
  }

  return {
    request,
    refreshLocale,
    get active() {
      return Boolean(worker || downloadAbort)
    },
  }
}
