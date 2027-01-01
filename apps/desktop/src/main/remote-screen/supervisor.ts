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
  decodeScreenBinaryFrame,
  encodeScreenBinaryFrame,
  isMotionInputMessage,
  parseScreenHostMessage,
  SCREEN_MOTION_CHANNEL_ID,
  SCREEN_PULSE_INTERVAL_MS,
  SCREEN_STALL_TIMEOUT_MS,
  type ScreenCodecId,
  type ScreenDiagSnapshot,
  type ScreenHostMessage,
  type ScreenHostState,
  type ScreenMode,
  type ScreenPermissionsStatus,
  type ScreenViewerMessage,
} from '../../shared/screen-protocol.ts'
import {
  allocateScreenHostIpcConfig,
  buildCodecFallbackDispatch,
  cleanupScreenHostIpcConfig,
  createTransientSecretScrubber,
  createUnavailableScreenHostAdapter,
  createViewerRecord,
  type ScreenHostIpcConfig,
  type ScreenHostSupervisor,
  type ScreenHostSupervisorOptions,
  type ScreenViewerTransport,
  type ViewerRecord,
} from './host-ipc.ts'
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
import {
  computeScreenVideoLimits,
  createCodecFallbackTracker,
  negotiateVideoCodecPlan,
} from './video-limits.ts'

export type {
  ScreenHostSupervisor,
  ScreenHostSupervisorOptions,
  ScreenViewerTransport,
}

export function createScreenHostSupervisor(
  options: ScreenHostSupervisorOptions = {},
): ScreenHostSupervisor {
  const adapter = options.adapter ?? createUnavailableScreenHostAdapter()
  const ipcTransport = options.ipcTransport ?? 'unix'
  const hostSupportsHevc = options.hostSupportsHevc ?? true
  const hostSupportsHevc444 = options.hostSupportsHevc444 ?? false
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

  let mode: ScreenMode = 'display'
  let locked = false
  let srcWidth = 1920
  let srcHeight = 1080
  let activeCodec: ScreenCodecId | null = null
  let fps = 0
  let bitrateKbps = 0
  let rttMs: number | null = null
  let lastFrameAtMs: number | null = null
  let sessionStartedAtMs: number | null = null
  let totalFramesReceived = 0
  let cumulativeDroppedFrames = 0
  let pulseSeq = 0
  let stalled = false
  let lastError: string | undefined
  let lastStatus: Extract<ScreenHostMessage, { type: 'status' }> | null = null
  let permissions: ScreenPermissionsStatus = {
    screenRecording: 'unknown',
    accessibility: 'unknown',
  }

  const scrubText = (input: string): string =>
    scrubber.scrub(input, activeIpc?.ephemeralToken)

  const reportSafeError = (context: string, rawError: unknown): void => {
    const rawMsg =
      rawError instanceof Error ? rawError.message : String(rawError)
    const safeMsg = scrubText(rawMsg)
    lastError = safeMsg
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
      }
    }, intervalMs)
    privacyHeartbeatTimer.unref?.()
  }

  const privacyPolicy = createScreenPrivacyPolicy({
    ttlMs: options.privacyTtlMs ?? PRIVACY_TTL_MS,
    onAutoLower: () => {
      stopPrivacyHeartbeatLoop()
      if (hostState === 'running' || hostState === 'degraded') {
        void Promise.resolve(
          adapter.sendCommand('supervisor', {
            type: 'privacy_screen',
            on: false,
          }),
        ).catch((error) => reportSafeError('privacy:lower', error))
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
      if (viewers.size > 0 && !disposed) return
    }
    if (hostState === 'idle' || hostState === 'stopped') {
      cleanupScreenHostIpcConfig(activeIpc)
      activeIpc = null
      lastStatus = null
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
        reportSafeError('host:stop', error)
      } finally {
        cleanupScreenHostIpcConfig(ipcToClean)
        hostState = disposed ? 'stopped' : 'idle'
        stalled = false
        lastFrameAtMs = null
        sessionStartedAtMs = null
        lastStatus = null
        if (stopSeq === seq) stopPromise = null
      }
    })()
    return stopPromise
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
      activeCodec = nextProfile.codec
      const { message, meta } = buildCodecFallbackDispatch({
        record,
        nextProfile,
        srcWidth,
        srcHeight,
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
    sessionStartedAtMs = nowFn()
    pulseTimer = setInterval(() => {
      if (disposed || viewers.size === 0) {
        stopPulseWatchdog()
        return
      }
      const nowMs = nowFn()
      const captureAgeMs = Math.max(
        0,
        nowMs - (lastFrameAtMs ?? sessionStartedAtMs ?? nowMs),
      )
      pulseSeq = (pulseSeq + 1) >>> 0
      broadcastJson({
        type: 'pulse',
        seq: pulseSeq,
        frames: totalFramesReceived,
        captureAgeMs,
        timestampMs: nowMs,
      })
      if (
        hostState === 'running' &&
        captureAgeMs >= stallTimeoutMs &&
        !stalled
      ) {
        stalled = true
        broadcastJson({
          type: 'rtc',
          state: 'stalled',
          codec: activeCodec ?? undefined,
          reason: 'capture_stalled',
        })
      }
      triggerCodecFallbackIfNeeded(nowMs)
    }, pulseIntervalMs)
    pulseTimer.unref?.()
  }

  const handleAdapterMessage = (
    rawMessage: ScreenHostMessage | unknown,
    targetViewerId?: string,
  ): void => {
    if (disposed) return
    let message: ScreenHostMessage
    try {
      message = parseScreenHostMessage(rawMessage)
    } catch (error) {
      reportSafeError('host:parseMessage', error)
      return
    }

    switch (message.type) {
      case 'status': {
        mode = message.mode
        if (message.width > 0 && message.height > 0) {
          srcWidth = message.width
          srcHeight = message.height
        }
        const wasLocked = locked
        locked = message.locked
        if (locked && !wasLocked) {
          privacyPolicy.onHostLocked()
          relockPolicy.onHostLocked()
        } else if (!locked && wasLocked) {
          privacyPolicy.onHostUnlocked()
        }
        if (message.error) {
          message = { ...message, error: scrubText(message.error) }
          lastError = message.error
          if (hostState === 'running') hostState = 'degraded'
        }
        lastStatus = message
        break
      }
      case 'rtc_offer':
        if (message.codec) activeCodec = message.codec
        if (message.motionChannelId === undefined) {
          message = { ...message, motionChannelId: SCREEN_MOTION_CHANNEL_ID }
        }
        break
      case 'rtc':
        if (message.codec) activeCodec = message.codec
        if (message.reason) {
          message = { ...message, reason: scrubText(message.reason) }
        }
        break
      case 'rtc_stats':
        activeCodec = message.codec
        fps = message.fps
        bitrateKbps = message.kbps
        rttMs = message.rttMs ?? rttMs
        if (message.framesDecoded !== undefined && message.framesDecoded > 0) {
          lastFrameAtMs = nowFn()
          stalled = false
          const targets = targetViewerId
            ? [viewers.get(targetViewerId)].filter(Boolean)
            : [...viewers.values()]
          for (const viewer of targets) {
            viewer?.codecTracker?.recordDecodedFrames(message.framesDecoded)
          }
        }
        break
      case 'unlock_result': {
        if (message.status === 'unlocked') relockPolicy.onRemoteUnlocked()
        if (message.message !== undefined) {
          message = { ...message, message: scrubText(message.message) }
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

  const handleAdapterBinaryFrame = (wireFrame: Uint8Array): void => {
    if (disposed || viewers.size === 0) return
    let decoded: ReturnType<typeof decodeScreenBinaryFrame>
    try {
      decoded = decodeScreenBinaryFrame(wireFrame)
    } catch (error) {
      reportSafeError('host:decodeBinaryFrame', error)
      return
    }
    lastFrameAtMs = nowFn()
    totalFramesReceived = (totalFramesReceived + 1) >>> 0
    stalled = false
    if (!activeCodec) activeCodec = 'jpeg'

    for (const record of viewers.values()) {
      if (!record.transport.connectParams.binary) continue
      const before = record.backpressure.getStats().droppedFrames
      const toSend = record.backpressure.enqueue(decoded)
      const after = record.backpressure.getStats().droppedFrames
      if (after > before) cumulativeDroppedFrames += after - before
      if (toSend) {
        try {
          record.transport.sendBinary(encodeScreenBinaryFrame(toSend))
        } catch (error) {
          reportSafeError('viewer:sendBinary', error)
        }
      }
    }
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
    activeIpc = allocateScreenHostIpcConfig(ipcTransport, options.runtimeDir)
    const seq = ++startSeq
    startPromise = (async () => {
      try {
        await adapter.start(activeIpc!, {
          onMessage: handleAdapterMessage,
          onBinaryFrame: handleAdapterBinaryFrame,
          onError: (error) => {
            hostState = 'degraded'
            reportSafeError('host:error', error)
          },
          onExit: (code, signal) => {
            if (disposed) return
            stopPulseWatchdog()
            stopPrivacyHeartbeatLoop()
            privacyPolicy.requestDisable('all_viewers_left')
            cleanupScreenHostIpcConfig(activeIpc)
            activeIpc = null
            lastStatus = null
            if (startSeq === seq) startPromise = null
            hostState = code === 0 ? 'stopped' : 'error'
            if (code !== 0) {
              lastError = `vela-screen-host exited unexpectedly (code=${String(code)}, signal=${String(signal)})`
            }
          },
        })
        if (
          !disposed &&
          (hostState === 'starting' || hostState === 'degraded')
        ) {
          if (hostState === 'starting') hostState = 'running'
          startPulseWatchdog()
        }
      } catch (error) {
        hostState = 'error'
        cleanupScreenHostIpcConfig(activeIpc)
        activeIpc = null
        reportSafeError('host:start', error)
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
      if (!record.sentStatus && lastStatus !== null) {
        deliverJsonToViewer(record, {
          ...lastStatus,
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
        case 'rtc_start': {
          if (message.view) record.view = message.view
          if (message.quality) record.quality = message.quality
          const limits = computeScreenVideoLimits(
            srcWidth,
            srcHeight,
            record.view,
            record.quality,
            record.background,
          )
          const codecPlan = negotiateVideoCodecPlan({
            hostSupportsHevc,
            hostSupportsHevc444,
            viewerCodecs: message.codecs,
            viewerHevc444: message.hevc444,
          })
          record.codecTracker = createCodecFallbackTracker(codecPlan, nowFn)
          activeCodec = codecPlan.selected.codec
          await adapter.sendCommand(viewerId, message, { limits, codecPlan })
          return
        }
        case 'rtc_quality': {
          if (message.view) record.view = message.view
          if (message.quality) record.quality = message.quality
          if (message.background !== undefined) {
            record.background = message.background
          }
          if (message.framesDecoded !== undefined) {
            record.codecTracker?.recordDecodedFrames(message.framesDecoded)
          }
          const limits = computeScreenVideoLimits(
            srcWidth,
            srcHeight,
            record.view,
            record.quality,
            record.background,
          )
          await adapter.sendCommand(viewerId, message, { limits })
          return
        }
        case 'rtc_stop':
          record.codecTracker = null
          await adapter.sendCommand(viewerId, message)
          return
        case 'privacy_screen':
          if (message.on) {
            const decision = privacyPolicy.requestEnable()
            if (!decision.allowed) {
              if (lastStatus) {
                deliverJsonToViewer(record, {
                  ...lastStatus,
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
      return { passed: outcome.passed, reason: outcome.reason }
    },

    recordPrivacyHeartbeat: () => privacyPolicy.recordHeartbeat(),
    handleLocalPrivacyEscape: () => privacyPolicy.onLocalEscapeOverride(),
    setRelockEnabled: (enabled: boolean) => relockPolicy.setEnabled(enabled),

    async probePermissions(): Promise<ScreenPermissionsStatus> {
      const probeFn =
        options.permissionProbe ??
        (adapter.probePermissions
          ? () => adapter.probePermissions!()
          : undefined)
      if (!probeFn) return { ...permissions }
      try {
        permissions = await probeFn()
      } catch (error) {
        reportSafeError('permissions:probe', error)
      }
      return { ...permissions }
    },

    getActiveViewerCount: () => viewers.size,
    getActiveIpcConfig: () => (activeIpc ? { ...activeIpc } : null),

    getDiagSnapshot(): ScreenDiagSnapshot {
      const captureAgeMs =
        lastFrameAtMs !== null ? Math.max(0, nowFn() - lastFrameAtMs) : null
      return {
        ok: true,
        hostState,
        activeViewers: viewers.size,
        mode,
        locked,
        codec: activeCodec,
        fps,
        bitrateKbps,
        rttMs,
        captureAgeMs,
        privacyState: privacyPolicy.getStatus().state,
        relockArmed: relockPolicy.getSnapshot().armed,
        permissions: { ...permissions },
        droppedFrames: cumulativeDroppedFrames,
        pulseSeq,
        stalled,
        ...(lastError ? { lastError: scrubText(lastError) } : {}),
      }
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
