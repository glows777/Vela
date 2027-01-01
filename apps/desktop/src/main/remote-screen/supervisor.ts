/**
 * Electron-free `ScreenHostSupervisor` for Vela Remote Screen Control.
 *
 * Manages on-demand `vela-screen-host` IPC lifecycle, TCC permission probing,
 * multi-viewer latest-only JPEG `frame_ack` backpressure, Slice 0 codec
 * negotiation + 1.5s HEVC 4:4:4 fallback, 1s `pulse` / 6s stall watchdog,
 * auto-relock & privacy curtain policies, strict secret redaction, and
 * bounded zero-leak teardown.
 */

import {
  encodeScreenBinaryFrame,
  isMotionInputMessage,
  parseScreenHostMessage,
  SCREEN_MOTION_CHANNEL_ID,
  SCREEN_PULSE_INTERVAL_MS,
  SCREEN_STALL_TIMEOUT_MS,
  type ScreenDiagSnapshot,
  type ScreenHostMessage,
  type ScreenHostState,
  type ScreenPermissionsStatus,
  type ScreenViewerMessage,
} from '../../shared/screen-protocol.ts'
import {
  allocateScreenHostIpcConfig,
  applyHostPulse,
  applyHostRtcStats,
  buildCodecFallbackDispatch,
  cleanupScreenHostIpcConfig,
  createScreenSessionMetrics,
  createTransientSecretScrubber,
  createViewerRecord,
  fanoutBinaryFrame,
  prepareViewerRtcQuality,
  prepareViewerRtcStart,
  type ScreenHostIpcConfig,
  type ScreenHostSupervisor,
  type ScreenHostSupervisorOptions,
  type ScreenViewerTransport,
  type ViewerRecord,
} from './host-ipc.ts'
import { createDefaultScreenHostAdapter } from './native-host-adapter.ts'
import {
  createScreenPrivacyPolicy,
  PRIVACY_HEARTBEAT_INTERVAL_MS,
  PRIVACY_TTL_MS,
  type ScreenPrivacySelfProofResult,
} from './privacy-policy.ts'
import {
  createScreenRelockPolicy,
  relockWhenViewerLeaves,
} from './relock-policy.ts'

export type {
  ScreenHostSupervisor,
  ScreenHostSupervisorOptions,
  ScreenViewerTransport,
}

export function createScreenHostSupervisor(
  options: ScreenHostSupervisorOptions = {},
): ScreenHostSupervisor {
  const adapter = options.adapter ?? createDefaultScreenHostAdapter()
  const ipcTransport = options.ipcTransport ?? 'unix'
  const hostSupportsHevc = options.hostSupportsHevc ?? true
  const hostSupportsHevc444 =
    options.hostSupportsHevc444 ??
    (process.platform === 'darwin' && process.arch === 'arm64')
  const pulseIntervalMs = Math.max(
    25,
    Math.round(options.pulseIntervalMs ?? SCREEN_PULSE_INTERVAL_MS),
  )
  const stallTimeoutMs = Math.max(
    pulseIntervalMs,
    Math.round(options.stallTimeoutMs ?? SCREEN_STALL_TIMEOUT_MS),
  )
  const nowFn = options.nowFn ?? Date.now
  const viewers = new Map<string, ViewerRecord>()
  const scrubber = createTransientSecretScrubber()
  const metrics = createScreenSessionMetrics()

  let hostState: ScreenHostState = 'idle'
  let activeIpc: ScreenHostIpcConfig | null = null
  let startPromise: Promise<void> | null = null
  let startSeq = 0
  let stopPromise: Promise<void> | null = null
  let stopSeq = 0
  let pendingRelockPromise: Promise<void> | null = null
  let pendingRelockSeq = 0
  let pulseTimer: ReturnType<typeof setInterval> | null = null
  let privacyHeartbeatTimer: ReturnType<typeof setInterval> | null = null
  let disposed = false

  const scrubText = (input: string, extraSecret?: string): string =>
    scrubber.scrub(input, extraSecret ?? activeIpc?.ephemeralToken)

  const reportSafeError = (
    context: string,
    rawError: unknown,
    extraSecret?: string,
  ): void => {
    const rawMsg =
      rawError instanceof Error ? rawError.message : String(rawError)
    const safeMsg = scrubText(rawMsg, extraSecret)
    metrics.lastError = safeMsg
    options.onError?.(context, new Error(safeMsg))
  }

  const deliverJsonToViewer = (
    record: ViewerRecord,
    message: ScreenHostMessage,
  ): void => {
    if (message.type === 'status') record.sentStatus = true
    try {
      record.transport.sendJson(message)
    } catch (error) {
      reportSafeError('viewer:sendJson', error)
    }
  }

  const broadcastJson = (message: ScreenHostMessage): void => {
    for (const record of viewers.values()) deliverJsonToViewer(record, message)
  }

  const syncAndBroadcastPrivacyStatus = (): void => {
    if (!metrics.lastStatus) return
    metrics.lastStatus = {
      ...metrics.lastStatus,
      privacyScreen: privacyPolicy.getStatus(),
    }
    if (!disposed && viewers.size > 0) {
      broadcastJson(metrics.lastStatus)
    }
  }

  const stopPrivacyHeartbeatLoop = (): void => {
    if (privacyHeartbeatTimer !== null) {
      clearInterval(privacyHeartbeatTimer)
      privacyHeartbeatTimer = null
    }
  }

  const startPrivacyHeartbeatLoop = (): void => {
    stopPrivacyHeartbeatLoop()
    const intervalMs = Math.min(
      PRIVACY_HEARTBEAT_INTERVAL_MS,
      Math.max(50, Math.floor((options.privacyTtlMs ?? PRIVACY_TTL_MS) / 4)),
    )
    privacyHeartbeatTimer = setInterval(() => {
      if (disposed || viewers.size === 0 || !privacyPolicy.recordHeartbeat()) {
        stopPrivacyHeartbeatLoop()
        return
      }
      if (hostState !== 'running' && hostState !== 'degraded') return
      void Promise.resolve(
        adapter.sendCommand(
          'supervisor',
          { type: 'privacy_screen', on: true },
          { privacyHeartbeat: true },
        ),
      ).catch((error) => reportSafeError('privacy:heartbeat', error))
    }, intervalMs)
    privacyHeartbeatTimer.unref?.()
  }

  const privacyPolicy = createScreenPrivacyPolicy({
    ttlMs: options.privacyTtlMs ?? PRIVACY_TTL_MS,
    onAutoLower: (reason) => {
      stopPrivacyHeartbeatLoop()
      if (hostState === 'running' || hostState === 'degraded') {
        void Promise.resolve(
          adapter.sendCommand('supervisor', {
            type: 'privacy_screen',
            on: false,
          }),
        ).catch((error) => reportSafeError('privacy:lower', error))
      }
      if (
        reason !== 'all_viewers_left' &&
        reason !== 'disposed' &&
        reason !== 'screen_locked'
      ) {
        syncAndBroadcastPrivacyStatus()
      }
    },
  })

  const stopPulseWatchdog = (): void => {
    if (pulseTimer !== null) {
      clearInterval(pulseTimer)
      pulseTimer = null
    }
  }

  const stopHostInternal = async (): Promise<void> => {
    if (stopPromise) return stopPromise
    if (startPromise) {
      await startPromise.catch(() => {})
      if (stopPromise) return stopPromise
      if (viewers.size > 0 && !disposed) return
    }
    if (hostState === 'idle' || hostState === 'stopped') {
      cleanupScreenHostIpcConfig(activeIpc)
      activeIpc = null
      metrics.resetOnHostStop()
      return
    }
    const seq = ++stopSeq
    stopPromise = (async () => {
      stopPulseWatchdog()
      stopPrivacyHeartbeatLoop()
      privacyPolicy.requestDisable('all_viewers_left')
      startPromise = null
      const ipcToClean = activeIpc
      activeIpc = null
      hostState = 'stopped'
      try {
        await adapter.stop()
      } catch (error) {
        reportSafeError('host:stop', error, ipcToClean?.ephemeralToken)
      } finally {
        cleanupScreenHostIpcConfig(ipcToClean)
        hostState = disposed ? 'stopped' : 'idle'
        metrics.resetOnHostStop()
        if (stopSeq === seq) stopPromise = null
      }
    })()
    return stopPromise
  }

  const stopIfIdleAfterRelockCancel = (): void => {
    if (
      !disposed &&
      viewers.size === 0 &&
      !relockPolicy.getSnapshot().pendingRelock &&
      pendingRelockPromise === null &&
      (hostState === 'running' ||
        hostState === 'degraded' ||
        hostState === 'starting')
    ) {
      void stopHostInternal()
    }
  }

  const relockPolicy = createScreenRelockPolicy({
    enabled:
      options.relockEnabled ??
      (options.relockSettings !== undefined
        ? relockWhenViewerLeaves(options.relockSettings)
        : true),
    graceMs: options.relockGraceMs ?? 0,
    onTriggerRelock: () => {
      const seq = ++pendingRelockSeq
      pendingRelockPromise = (async () => {
        try {
          if (hostState === 'running' || hostState === 'degraded') {
            await adapter.sendCommand('supervisor', { type: 'lock' })
          }
        } catch (error) {
          reportSafeError('relock:dispatch', error)
        } finally {
          if (pendingRelockSeq === seq) pendingRelockPromise = null
          if (viewers.size === 0 && !disposed) await stopHostInternal()
        }
      })()
    },
  })

  const triggerCodecFallbackIfNeeded = (nowMs: number): void => {
    for (const record of viewers.values()) {
      const nextProfile = record.codecTracker?.evaluate(nowMs)
      if (!nextProfile) continue
      metrics.activeCodec = nextProfile.codec
      const { message, meta } = buildCodecFallbackDispatch({
        record,
        nextProfile,
        srcWidth: metrics.srcWidth,
        srcHeight: metrics.srcHeight,
        hostSupportsHevc,
        hostSupportsHevc444,
      })
      deliverJsonToViewer(record, {
        type: 'rtc',
        state: 'reconnecting',
        codec: nextProfile.codec,
        reason: 'hevc444_decode_timeout',
      })
      void Promise.resolve(
        adapter.sendCommand(record.transport.id, message, meta),
      ).catch((error) => reportSafeError('codec:fallback', error))
    }
  }

  const startPulseWatchdog = (): void => {
    stopPulseWatchdog()
    metrics.sessionStartedAtMs = nowFn()
    pulseTimer = setInterval(() => {
      if (disposed || viewers.size === 0) {
        stopPulseWatchdog()
        return
      }
      const nowMs = nowFn()
      const captureAgeMs = Math.max(
        0,
        nowMs - (metrics.lastFrameAtMs ?? metrics.sessionStartedAtMs ?? nowMs),
      )
      metrics.pulseSeq = (metrics.pulseSeq + 1) >>> 0
      broadcastJson({
        type: 'pulse',
        seq: metrics.pulseSeq,
        frames: metrics.totalFramesReceived,
        captureAgeMs,
        timestampMs: nowMs,
      })
      if (
        hostState === 'running' &&
        captureAgeMs >= stallTimeoutMs &&
        !metrics.stalled
      ) {
        metrics.stalled = true
        broadcastJson({
          type: 'rtc',
          state: 'stalled',
          codec: metrics.activeCodec ?? undefined,
          reason: 'capture_stalled',
        })
      }
      triggerCodecFallbackIfNeeded(nowMs)
    }, pulseIntervalMs)
    pulseTimer.unref?.()
  }

  const handleAdapterMessage = (
    generationSeq: number,
    ipcToken: string,
    rawMessage: ScreenHostMessage | unknown,
    targetViewerId?: string,
  ): void => {
    if (disposed || generationSeq !== startSeq) return
    let message: ScreenHostMessage
    try {
      message = parseScreenHostMessage(rawMessage)
    } catch (error) {
      reportSafeError('host:parseMessage', error, ipcToken)
      return
    }

    switch (message.type) {
      case 'status': {
        metrics.mode = message.mode
        if (message.width > 0 && message.height > 0) {
          metrics.srcWidth = message.width
          metrics.srcHeight = message.height
        }
        const wasLocked = metrics.locked
        metrics.locked = message.locked
        if (metrics.locked && !wasLocked) {
          privacyPolicy.onHostLocked()
          relockPolicy.onHostLocked()
          stopIfIdleAfterRelockCancel()
        } else if (!metrics.locked && wasLocked) {
          privacyPolicy.onHostUnlocked()
        }
        const syncedPrivacy = privacyPolicy.syncHostStatus(
          message.privacyScreen,
        )
        if (syncedPrivacy.state === 'on' && viewers.size > 0) {
          if (privacyHeartbeatTimer === null) startPrivacyHeartbeatLoop()
        } else {
          stopPrivacyHeartbeatLoop()
        }
        if (message.error) {
          message = { ...message, error: scrubText(message.error, ipcToken) }
          metrics.lastError = message.error
          if (hostState === 'running') hostState = 'degraded'
        }
        message = { ...message, privacyScreen: syncedPrivacy }
        metrics.lastStatus = message
        break
      }
      case 'rtc_offer':
        if (message.codec) metrics.activeCodec = message.codec
        if (message.motionChannelId === undefined) {
          message = { ...message, motionChannelId: SCREEN_MOTION_CHANNEL_ID }
        }
        break
      case 'rtc':
        if (message.codec) metrics.activeCodec = message.codec
        if (message.reason) {
          message = { ...message, reason: scrubText(message.reason, ipcToken) }
        }
        break
      case 'rtc_stats':
        applyHostRtcStats({
          message,
          metrics,
          viewers,
          targetViewerId,
          nowMs: nowFn(),
          stallTimeoutMs,
        })
        break
      case 'pulse':
        applyHostPulse({
          message,
          metrics,
          nowMs: nowFn(),
          stallTimeoutMs,
        })
        break
      case 'unlock_result': {
        if (message.status === 'unlocked') relockPolicy.onRemoteUnlocked()
        if (message.message !== undefined) {
          message = {
            ...message,
            message: scrubText(message.message, ipcToken),
          }
        }
        const targets = targetViewerId
          ? [viewers.get(targetViewerId)].filter(Boolean)
          : [...viewers.values()]
        for (const rec of targets) {
          if (!rec) continue
          rec.releaseUnlockSecret?.()
          rec.releaseUnlockSecret = null
        }
        break
      }
      default:
        break
    }

    if (targetViewerId) {
      const target = viewers.get(targetViewerId)
      if (target) deliverJsonToViewer(target, message)
      return
    }
    broadcastJson(message)
  }

  const handleAdapterBinaryFrame = (
    generationSeq: number,
    ipcToken: string,
    wireFrame: Uint8Array,
  ): void => {
    if (disposed || generationSeq !== startSeq || viewers.size === 0) return
    fanoutBinaryFrame({
      wireFrame,
      viewers,
      metrics,
      nowMs: nowFn(),
      onDecodeError: (error) =>
        reportSafeError('host:decodeBinaryFrame', error, ipcToken),
      onSendError: (error) =>
        reportSafeError('viewer:sendBinary', error, ipcToken),
    })
  }

  const ensureHostStarted = async (): Promise<void> => {
    for (;;) {
      if (disposed) throw new Error('ScreenHostSupervisor is disposed')
      if (stopPromise) {
        await stopPromise
        continue
      }
      if (startPromise) {
        await startPromise
        if (hostState === 'running' || hostState === 'degraded') return
        continue
      }
      if (hostState === 'running' || hostState === 'degraded') return
      break
    }

    hostState = 'starting'
    const ipc = allocateScreenHostIpcConfig(ipcTransport, options.runtimeDir)
    activeIpc = ipc
    const seq = ++startSeq
    startPromise = (async () => {
      try {
        await adapter.start(ipc, {
          onMessage: (msg, targetViewerId) =>
            handleAdapterMessage(seq, ipc.ephemeralToken, msg, targetViewerId),
          onBinaryFrame: (frame) =>
            handleAdapterBinaryFrame(seq, ipc.ephemeralToken, frame),
          onError: (error) => {
            if (disposed || seq !== startSeq) return
            hostState = 'degraded'
            reportSafeError('host:error', error, ipc.ephemeralToken)
          },
          onExit: (code, signal) => {
            if (
              disposed ||
              seq !== startSeq ||
              stopPromise !== null ||
              hostState === 'stopped'
            ) {
              return
            }
            stopPulseWatchdog()
            stopPrivacyHeartbeatLoop()
            privacyPolicy.requestDisable('all_viewers_left')
            cleanupScreenHostIpcConfig(activeIpc)
            activeIpc = null
            metrics.resetOnHostStop()
            startPromise = null
            const cleanExit = code === 0 || signal === 'SIGTERM'
            hostState = cleanExit ? 'stopped' : 'error'
            if (!cleanExit) {
              metrics.lastError = `vela-screen-host exited unexpectedly (code=${String(code)}, signal=${String(signal)})`
            }
          },
        })
        const ok = !disposed && seq === startSeq
        if (ok && (hostState === 'starting' || hostState === 'degraded')) {
          if (hostState === 'starting') hostState = 'running'
          startPulseWatchdog()
        }
      } catch (error) {
        if (seq === startSeq) {
          hostState = 'error'
          cleanupScreenHostIpcConfig(ipc)
          activeIpc = null
          metrics.resetOnHostStop()
        }
        reportSafeError('host:start', error, ipc.ephemeralToken)
        throw error
      } finally {
        if (startSeq === seq) startPromise = null
      }
    })()

    return startPromise
  }

  return {
    async attachViewer(viewer: ScreenViewerTransport): Promise<void> {
      if (disposed) {
        viewer.close(1001, 'Screen host supervisor shutting down')
        return
      }
      const record = createViewerRecord(viewer)
      viewers.set(viewer.id, record)
      relockPolicy.onViewerJoined()

      try {
        await ensureHostStarted()
      } catch {
        record.resolveReady(false)
        if (viewers.get(viewer.id) === record) {
          viewers.delete(viewer.id)
          relockPolicy.onViewerLeft()
        }
        viewer.close(1011, 'Failed to start screen host')
        return
      }

      if (disposed || viewers.get(viewer.id) !== record) {
        record.resolveReady(false)
        return
      }
      if (!record.sentStatus && metrics.lastStatus !== null) {
        deliverJsonToViewer(record, {
          ...metrics.lastStatus,
          privacyScreen: privacyPolicy.getStatus(),
        })
      }
      if (viewer.connectParams.displayId !== undefined) {
        await adapter.sendCommand(viewer.id, {
          type: 'select_display',
          displayId: viewer.connectParams.displayId,
        })
      }
      if (disposed || viewers.get(viewer.id) !== record) {
        record.resolveReady(false)
        return
      }
      if (viewer.connectParams.windowId !== undefined) {
        await adapter.sendCommand(viewer.id, {
          type: 'select_window',
          windowId: viewer.connectParams.windowId,
        })
      }
      if (disposed || viewers.get(viewer.id) !== record) {
        record.resolveReady(false)
        return
      }
      record.ready = true
      record.resolveReady(true)
    },

    async detachViewer(viewerId: string): Promise<void> {
      const record = viewers.get(viewerId)
      if (!record) return
      record.resolveReady(false)
      record.releaseUnlockSecret?.()
      record.releaseUnlockSecret = null
      record.backpressure.clear()
      viewers.delete(viewerId)
      if (viewers.size === 0) {
        stopPrivacyHeartbeatLoop()
        privacyPolicy.requestDisable('all_viewers_left')
      }
      relockPolicy.onViewerLeft()

      if (pendingRelockPromise) {
        await pendingRelockPromise
      } else if (
        viewers.size === 0 &&
        !relockPolicy.getSnapshot().pendingRelock
      ) {
        await stopHostInternal()
      }
    },

    async handleViewerMessage(
      viewerId: string,
      message: ScreenViewerMessage,
    ): Promise<void> {
      const record = viewers.get(viewerId)
      if (!record || disposed) return
      if (!record.ready) {
        const ok = await record.readyPromise
        if (!ok || disposed || viewers.get(viewerId) !== record) return
      }

      switch (message.type) {
        case 'frame_ack': {
          const next = record.backpressure.ack(message.seq)
          if (next && record.transport.connectParams.binary) {
            try {
              record.transport.sendBinary(encodeScreenBinaryFrame(next))
            } catch (error) {
              reportSafeError('viewer:sendBinary', error)
            }
          }
          return
        }
        case 'rtc_start':
          await adapter.sendCommand(
            viewerId,
            message,
            prepareViewerRtcStart({
              record,
              message,
              metrics,
              hostSupportsHevc,
              hostSupportsHevc444,
              nowFn,
            }),
          )
          return
        case 'rtc_quality':
          await adapter.sendCommand(
            viewerId,
            message,
            prepareViewerRtcQuality({ record, message, metrics }),
          )
          return
        case 'rtc_stop':
          record.codecTracker = null
          await adapter.sendCommand(viewerId, message)
          return
        case 'privacy_screen':
          if (message.on) {
            const decision = privacyPolicy.requestEnable()
            if (!decision.allowed) {
              if (metrics.lastStatus) {
                deliverJsonToViewer(record, {
                  ...metrics.lastStatus,
                  privacyScreen: privacyPolicy.getStatus(),
                })
              }
              return
            }
          } else {
            stopPrivacyHeartbeatLoop()
            privacyPolicy.requestDisable('viewer_requested')
          }
          await adapter.sendCommand(viewerId, message)
          return
        case 'unlock': {
          record.releaseUnlockSecret?.()
          const releaseSecret = scrubber.track(message.password)
          record.releaseUnlockSecret = releaseSecret
          try {
            await adapter.sendCommand(viewerId, message)
          } catch (error) {
            reportSafeError('host:unlock', error)
            deliverJsonToViewer(record, {
              type: 'unlock_result',
              status: 'error',
              message: 'unlock_failed',
            })
            if (record.releaseUnlockSecret === releaseSecret) {
              record.releaseUnlockSecret = null
            }
            releaseSecret()
          }
          return
        }
        case 'pointer':
          await adapter.sendCommand(viewerId, message, {
            channel: isMotionInputMessage(message) ? 'motion' : 'input',
          })
          return
        default:
          await adapter.sendCommand(viewerId, message)
      }
    },

    completePrivacySelfProof(proof: ScreenPrivacySelfProofResult) {
      const outcome = privacyPolicy.completeSelfProof(proof)
      if (outcome.passed && viewers.size > 0) startPrivacyHeartbeatLoop()
      else stopPrivacyHeartbeatLoop()
      syncAndBroadcastPrivacyStatus()
      return { passed: outcome.passed, reason: outcome.reason }
    },

    recordPrivacyHeartbeat: () => privacyPolicy.recordHeartbeat(),

    handleLocalPrivacyEscape(): void {
      privacyPolicy.onLocalEscapeOverride()
    },

    setRelockEnabled(enabled: boolean): void {
      relockPolicy.setEnabled(enabled)
      stopIfIdleAfterRelockCancel()
    },

    async probePermissions(): Promise<ScreenPermissionsStatus> {
      const probeFn =
        options.permissionProbe ??
        (adapter.probePermissions
          ? () => adapter.probePermissions!()
          : undefined)
      if (!probeFn) return { ...metrics.permissions }
      try {
        metrics.permissions = await probeFn()
      } catch (error) {
        reportSafeError('permissions:probe', error)
      }
      return { ...metrics.permissions }
    },

    getActiveViewerCount: () => viewers.size,
    getActiveIpcConfig: () => (activeIpc ? { ...activeIpc } : null),

    getDiagSnapshot(): ScreenDiagSnapshot {
      return metrics.toDiagSnapshot({
        hostState,
        activeViewers: viewers.size,
        privacyState: privacyPolicy.getStatus().state,
        relockArmed: relockPolicy.getSnapshot().armed,
        nowMs: nowFn(),
        scrub: scrubText,
      })
    },

    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      stopPulseWatchdog()
      stopPrivacyHeartbeatLoop()
      const relockSnap = relockPolicy.getSnapshot()
      const shouldRelock = relockSnap.armed || relockSnap.pendingRelock
      relockPolicy.dispose()
      privacyPolicy.dispose()
      for (const record of [...viewers.values()]) {
        record.resolveReady(false)
        record.releaseUnlockSecret?.()
        record.releaseUnlockSecret = null
        record.backpressure.clear()
        try {
          record.transport.close(1001, 'Bridge shutting down')
        } catch {
          // Ignore close errors during shutdown.
        }
      }
      viewers.clear()
      if (startPromise) await startPromise.catch(() => {})
      if (pendingRelockPromise) {
        await pendingRelockPromise.catch(() => {})
      } else if (
        shouldRelock &&
        (hostState === 'running' || hostState === 'degraded')
      ) {
        try {
          await adapter.sendCommand('supervisor', { type: 'lock' })
        } catch (error) {
          reportSafeError('relock:dispose', error)
        }
      }
      scrubber.dispose()
      await stopHostInternal()
    },
  }
}
