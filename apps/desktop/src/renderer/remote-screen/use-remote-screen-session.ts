/**
 * React session hook driving one Vela Desktop Remote Screen connection:
 * - Main-Process `/v1/screen/ws` signaling & binary JPEG fallback via `window.vela.remoteScreen`
 * - Native Chromium `RTCPeerConnection` (video + separate Opus audio stream + `input` & `motion` DCs)
 * - `createImageBitmap` JPEG canvas decoding (0 CSP weakening, immediate `bitmap.close()`)
 * - `showsLiveVideo` lock-screen & display-switch occlusion guard
 * - 6s `pulse` stall detection -> automatic soft reconnect
 * - `document.visibilityState` background 5fps throttle & restore
 * - Bidirectional clipboard sync (echo-suppressed)
 */

import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import type { RemoteHostId } from '../../shared/remote-hosts.ts'
import type {
  RemoteScreenErrorCode,
  RemoteScreenEvent,
  RemoteScreenSessionState,
} from '../../shared/remote-screen-bridge.ts'
import {
  SCREEN_MOTION_CHANNEL_ID,
  SCREEN_STALL_TIMEOUT_MS,
  type ScreenCodecId,
  type ScreenHostMessage,
  type ScreenUnlockStatus,
  type ScreenViewerMessage,
  type ScreenWindowSummary,
} from '../../shared/screen-protocol.ts'
import { vela } from '../vela.ts'
import {
  type DesktopQualityPresetId,
  detectDesktopScreenCodecs,
  SCREEN_QUALITY_PRESETS,
} from './codec-capabilities.ts'
import {
  createInitialVideoLayerState,
  isPulseStalled,
  reduceVideoLayerOnRenegotiate,
  reduceVideoLayerOnRtcState,
  reduceVideoLayerOnStatus,
  reduceVideoLayerOnVideoFrame,
  shouldShowLiveVideo,
  type VideoLayerState,
} from './video-visibility.ts'

export type RemoteScreenStatusSnapshot = Extract<
  ScreenHostMessage,
  { type: 'status' }
>

export type RemoteScreenLiveStats = {
  width: number
  height: number
  fps: number
  kbps: number
  rttMs: number | null
  codec: ScreenCodecId | null
  captureAgeMs: number | null
}

export type RemoteScreenUnlockFeedback = {
  status: ScreenUnlockStatus
  message?: string
  seq: number
}

const WS_MOTION_INTERVAL_MS = 24
const DC_MOTION_INTERVAL_MS = 6
const RTC_STATS_POLL_MS = 1_000
const PULSE_WATCHDOG_INTERVAL_MS = 1_000

type VideoFrameCallbackElement = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: () => void) => number
  cancelVideoFrameCallback?: (handle: number) => void
}

export function useRemoteScreenSession({
  hostId,
  videoRef,
  audioRef,
  canvasRef,
  onFullscreenEvent,
}: {
  hostId: RemoteHostId
  videoRef: RefObject<HTMLVideoElement | null>
  audioRef: RefObject<HTMLAudioElement | null>
  canvasRef: RefObject<HTMLCanvasElement | null>
  onFullscreenEvent?: (fullscreen: boolean) => void
}) {
  const [connectionState, setConnectionState] =
    useState<RemoteScreenSessionState>('connecting')
  const [errorCode, setErrorCode] = useState<RemoteScreenErrorCode | null>(null)
  const [errorMessageText, setErrorMessageText] = useState<string | null>(null)
  const [hostName, setHostName] = useState<string | null>(null)
  const [status, setStatus] = useState<RemoteScreenStatusSnapshot | null>(null)
  const [windows, setWindows] = useState<ScreenWindowSummary[]>([])
  const [liveStats, setLiveStats] = useState<RemoteScreenLiveStats | null>(null)
  const [qualityPreset, setQualityPresetState] =
    useState<DesktopQualityPresetId>('balanced')
  const [audioMuted, setAudioMuted] = useState(false)
  const [videoLayer, setVideoLayer] = useState<VideoLayerState>(
    createInitialVideoLayerState,
  )
  const [hasJpegFrame, setHasJpegFrame] = useState(false)
  const [unlockFeedback, setUnlockFeedback] =
    useState<RemoteScreenUnlockFeedback | null>(null)
  const [reconnectToken, setReconnectToken] = useState(0)

  const sessionIdRef = useRef<string | null>(null)
  const pcRef = useRef<RTCPeerConnection | null>(null)
  const inputDcRef = useRef<RTCDataChannel | null>(null)
  const motionDcRef = useRef<RTCDataChannel | null>(null)
  const pendingRemoteIceRef = useRef<RTCIceCandidateInit[]>([])
  const remoteDescSetRef = useRef(false)
  const lastActivityAtRef = useRef<number | null>(null)
  const lastDecodedFramesRef = useRef(0)
  const lastRemoteClipboardRef = useRef<string | null>(null)
  const qualityPresetRef = useRef<DesktopQualityPresetId>(qualityPreset)
  qualityPresetRef.current = qualityPreset
  const audioMutedRef = useRef(audioMuted)
  audioMutedRef.current = audioMuted
  const onFullscreenEventRef = useRef(onFullscreenEvent)
  onFullscreenEventRef.current = onFullscreenEvent
  const vfcHandleRef = useRef<number | null>(null)
  const jpegDecodeBusyRef = useRef(false)
  const pendingJpegRef = useRef<{
    seq: number
    width: number
    height: number
    bytes: Uint8Array
  } | null>(null)

  const sendOverWs = useCallback((message: ScreenViewerMessage) => {
    const sid = sessionIdRef.current
    const bridge = vela?.remoteScreen
    if (!sid || !bridge) return
    void bridge.send(sid, message).catch(() => {})
  }, [])

  const sendUnlock = useCallback(async (password: string): Promise<void> => {
    const sid = sessionIdRef.current
    const bridge = vela?.remoteScreen
    if (!sid || !bridge) {
      throw new Error('Remote screen session is not connected.')
    }
    await bridge.send(sid, { type: 'unlock', password })
  }, [])

  const sendInput = useCallback(
    (message: ScreenViewerMessage) => {
      const dc = inputDcRef.current
      if (dc && dc.readyState === 'open') {
        try {
          dc.send(JSON.stringify(message))
          return
        } catch {
          // Fall through to WS.
        }
      }
      sendOverWs(message)
    },
    [sendOverWs],
  )

  const sendMotion = useCallback(
    (message: Extract<ScreenViewerMessage, { type: 'pointer' }>) => {
      const dc = motionDcRef.current
      if (dc && dc.readyState === 'open') {
        try {
          dc.send(JSON.stringify(message))
          return
        } catch {
          // Fall through to WS.
        }
      }
      sendOverWs(message)
    },
    [sendOverWs],
  )

  const isMotionDcOpen = useCallback(
    () => motionDcRef.current?.readyState === 'open',
    [],
  )

  const currentMotionIntervalMs = useCallback(
    () => (isMotionDcOpen() ? DC_MOTION_INTERVAL_MS : WS_MOTION_INTERVAL_MS),
    [isMotionDcOpen],
  )

  const currentViewSize = useCallback(() => {
    const el = canvasRef.current?.parentElement
    if (!el) return { w: 1920, h: 1080 }
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1
    return {
      w: Math.max(320, Math.round(el.clientWidth * dpr)),
      h: Math.max(240, Math.round(el.clientHeight * dpr)),
    }
  }, [canvasRef])

  const closePeerConnection = useCallback(() => {
    const videoEl = videoRef.current as VideoFrameCallbackElement | null
    if (
      videoEl &&
      vfcHandleRef.current !== null &&
      typeof videoEl.cancelVideoFrameCallback === 'function'
    ) {
      try {
        videoEl.cancelVideoFrameCallback(vfcHandleRef.current)
      } catch {
        // Ignore cancellation errors on detached elements.
      }
    }
    vfcHandleRef.current = null
    inputDcRef.current = null
    motionDcRef.current = null
    pendingRemoteIceRef.current = []
    remoteDescSetRef.current = false
    lastDecodedFramesRef.current = 0
    const pc = pcRef.current
    pcRef.current = null
    if (pc) {
      pc.onicecandidate = null
      pc.ontrack = null
      pc.ondatachannel = null
      pc.onconnectionstatechange = null
      try {
        pc.close()
      } catch {
        // Ignore close errors.
      }
    }
    if (videoEl) videoEl.srcObject = null
    if (audioRef.current) audioRef.current.srcObject = null
    setVideoLayer((prev) => reduceVideoLayerOnRtcState(prev, false))
  }, [audioRef, videoRef])

  const armVideoFrameNotification = useCallback(() => {
    const videoEl = videoRef.current as VideoFrameCallbackElement | null
    if (!videoEl) return
    const onFrame = () => {
      vfcHandleRef.current = null
      lastActivityAtRef.current = Date.now()
      setVideoLayer((prev) => reduceVideoLayerOnVideoFrame(prev))
    }
    if (typeof videoEl.requestVideoFrameCallback === 'function') {
      if (vfcHandleRef.current !== null && videoEl.cancelVideoFrameCallback) {
        try {
          videoEl.cancelVideoFrameCallback(vfcHandleRef.current)
        } catch {
          // Ignore.
        }
      }
      vfcHandleRef.current = videoEl.requestVideoFrameCallback(onFrame)
    } else {
      const handlePlaying = () => {
        videoEl.removeEventListener('playing', handlePlaying)
        onFrame()
      }
      videoEl.addEventListener('playing', handlePlaying, { once: true })
    }
  }, [videoRef])

  const flushJpegQueue = useCallback(async () => {
    if (jpegDecodeBusyRef.current) return
    const next = pendingJpegRef.current
    if (!next) return
    pendingJpegRef.current = null
    jpegDecodeBusyRef.current = true
    try {
      const owned = next.bytes.slice()
      const blob = new Blob([owned], { type: 'image/jpeg' })
      if (typeof createImageBitmap === 'function') {
        const bitmap = await createImageBitmap(blob)
        try {
          const canvas = canvasRef.current
          if (canvas) {
            if (canvas.width !== next.width || canvas.height !== next.height) {
              canvas.width = next.width
              canvas.height = next.height
            }
            const ctx = canvas.getContext('2d')
            ctx?.drawImage(bitmap, 0, 0, next.width, next.height)
            setHasJpegFrame(true)
          }
        } finally {
          bitmap.close()
        }
      }
    } catch {
      // Ignore transient decode failure on partial/corrupted JPEG frame.
    } finally {
      sendOverWs({ type: 'frame_ack', seq: next.seq })
      jpegDecodeBusyRef.current = false
      if (pendingJpegRef.current) {
        void flushJpegQueue()
      }
    }
  }, [canvasRef, sendOverWs])

  const handleRtcOffer = useCallback(
    async (
      offer: Extract<ScreenHostMessage, { type: 'rtc_offer' }>,
      activeSessionId: string,
    ) => {
      if (typeof RTCPeerConnection === 'undefined') return
      closePeerConnection()
      setVideoLayer((prev) => reduceVideoLayerOnRenegotiate(prev))

      const pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle' })
      pcRef.current = pc
      remoteDescSetRef.current = false
      pendingRemoteIceRef.current = []

      const motionId = offer.motionChannelId ?? SCREEN_MOTION_CHANNEL_ID
      try {
        motionDcRef.current = pc.createDataChannel('motion', {
          ordered: false,
          maxRetransmits: 0,
          negotiated: true,
          id: motionId,
        })
      } catch {
        motionDcRef.current = null
      }

      pc.ondatachannel = (event) => {
        if (pcRef.current !== pc) return
        if (event.channel.label === 'input') {
          inputDcRef.current = event.channel
        }
      }

      pc.ontrack = (event) => {
        if (pcRef.current !== pc) return
        const stream = event.streams[0] ?? new MediaStream([event.track])
        if (event.track.kind === 'video') {
          const videoEl = videoRef.current
          if (videoEl) {
            videoEl.srcObject = stream
            videoEl.muted = true
            armVideoFrameNotification()
            void videoEl.play().catch(() => {})
          }
        } else if (event.track.kind === 'audio') {
          const audioEl = audioRef.current
          if (audioEl) {
            audioEl.srcObject = stream
            audioEl.muted = audioMutedRef.current
            void audioEl.play().catch(() => {})
          }
        }
      }

      pc.onicecandidate = (event) => {
        if (pcRef.current !== pc || sessionIdRef.current !== activeSessionId) {
          return
        }
        if (!event.candidate?.candidate) return
        sendOverWs({
          type: 'rtc_ice',
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid,
          sdpMLineIndex: event.candidate.sdpMLineIndex,
        })
      }

      pc.onconnectionstatechange = () => {
        if (pcRef.current !== pc) return
        const connected = pc.connectionState === 'connected'
        setVideoLayer((prev) => reduceVideoLayerOnRtcState(prev, connected))
        if (connected) {
          lastActivityAtRef.current = Date.now()
          armVideoFrameNotification()
        }
      }

      try {
        await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp })
        if (pcRef.current !== pc) return
        remoteDescSetRef.current = true
        for (const candidate of pendingRemoteIceRef.current.splice(0)) {
          await pc.addIceCandidate(candidate).catch(() => {})
        }
        const answer = await pc.createAnswer()
        if (pcRef.current !== pc) return
        await pc.setLocalDescription(answer)
        if (pcRef.current !== pc || sessionIdRef.current !== activeSessionId) {
          return
        }
        if (answer.sdp) {
          sendOverWs({ type: 'rtc_answer', sdp: answer.sdp })
        }
      } catch {
        closePeerConnection()
      }
    },
    [
      armVideoFrameNotification,
      audioRef,
      closePeerConnection,
      sendOverWs,
      videoRef,
    ],
  )

  const handleHostMessage = useCallback(
    (message: ScreenHostMessage, activeSessionId: string) => {
      switch (message.type) {
        case 'status':
          setStatus(message)
          setVideoLayer((prev) => {
            const next = reduceVideoLayerOnStatus(prev, message)
            if (
              next.rtcConnected &&
              !next.hasRenderedVideoFrame &&
              !next.locked
            ) {
              armVideoFrameNotification()
            }
            return next
          })
          break
        case 'rtc_offer':
          void handleRtcOffer(message, activeSessionId)
          break
        case 'rtc_ice': {
          const init: RTCIceCandidateInit = {
            candidate: message.candidate,
            ...(message.sdpMid !== undefined ? { sdpMid: message.sdpMid } : {}),
            ...(message.sdpMLineIndex !== undefined
              ? { sdpMLineIndex: message.sdpMLineIndex }
              : {}),
          }
          const pc = pcRef.current
          if (pc && remoteDescSetRef.current) {
            void pc.addIceCandidate(init).catch(() => {})
          } else {
            pendingRemoteIceRef.current.push(init)
          }
          break
        }
        case 'rtc':
          if (
            message.state === 'reconnecting' ||
            message.state === 'stalled' ||
            message.state === 'closed' ||
            message.state === 'failed' ||
            message.state === 'fallback_jpeg'
          ) {
            setVideoLayer((prev) => reduceVideoLayerOnRenegotiate(prev))
          }
          break
        case 'rtc_stats':
          if (message.fps > 0) lastActivityAtRef.current = Date.now()
          setLiveStats({
            width: message.width,
            height: message.height,
            fps: message.fps,
            kbps: message.kbps,
            rttMs: message.rttMs ?? null,
            codec: message.codec,
            captureAgeMs: message.captureAgeMs,
          })
          break
        case 'pulse':
          lastActivityAtRef.current = Date.now()
          break
        case 'windows':
          setWindows(message.windows)
          break
        case 'clipboard':
          if (message.text !== lastRemoteClipboardRef.current) {
            lastRemoteClipboardRef.current = message.text
            void vela?.copyMessageCode?.(message.text).catch(() => {})
          }
          break
        case 'unlock_result':
          setUnlockFeedback((prev) => ({
            status: message.status,
            message: message.message,
            seq: (prev?.seq ?? 0) + 1,
          }))
          break
      }
    },
    [armVideoFrameNotification, handleRtcOffer],
  )

  // Connect & subscribe to Main-Process Remote Screen session events.
  useEffect(() => {
    void reconnectToken
    const bridge = vela?.remoteScreen
    if (!bridge) {
      setConnectionState('error')
      setErrorCode('connection_failed')
      setErrorMessageText(null)
      return
    }
    let cancelled = false
    let activeSid: string | null = null

    setConnectionState('connecting')
    setErrorCode(null)
    setErrorMessageText(null)
    setStatus(null)
    setWindows([])
    setLiveStats(null)
    setHasJpegFrame(false)
    setVideoLayer(createInitialVideoLayerState())
    lastActivityAtRef.current = null

    const startRtcNegotiation = async (sid: string) => {
      const detected = await detectDesktopScreenCodecs()
      if (cancelled || sessionIdRef.current !== sid) return
      const preset = SCREEN_QUALITY_PRESETS[qualityPresetRef.current]
      void bridge
        .send(sid, {
          type: 'rtc_start',
          audio: true,
          view: currentViewSize(),
          quality: preset,
          codecs: detected.codecs,
          hevc444: detected.hevc444,
        })
        .catch(() => {})
    }

    const unsubscribe = bridge.onEvent((event: RemoteScreenEvent) => {
      if (cancelled) return
      if (event.type === 'fullscreen') {
        onFullscreenEventRef.current?.(event.fullscreen)
        return
      }
      if (!activeSid || event.sessionId !== activeSid) return

      if (event.type === 'state') {
        setConnectionState(event.state)
        setErrorCode(event.errorCode ?? null)
        setErrorMessageText(event.error ?? null)
        if (event.state === 'connected') {
          lastActivityAtRef.current = Date.now()
          void startRtcNegotiation(activeSid)
        } else if (
          event.state === 'disconnected' ||
          event.state === 'error' ||
          event.state === 'reconnecting'
        ) {
          closePeerConnection()
        }
        return
      }

      if (event.type === 'message') {
        handleHostMessage(event.message, activeSid)
        return
      }

      if (event.type === 'frame') {
        lastActivityAtRef.current = Date.now()
        pendingJpegRef.current = {
          seq: event.seq,
          width: event.width,
          height: event.height,
          bytes: event.bytes,
        }
        void flushJpegQueue()
      }
    })

    void bridge
      .connect(hostId, { fit: currentViewSize() })
      .then((res) => {
        if (cancelled) {
          void bridge.disconnect(res.sessionId).catch(() => {})
          return
        }
        activeSid = res.sessionId
        sessionIdRef.current = res.sessionId
        setHostName(res.hostName)
      })
      .catch((cause) => {
        if (cancelled) return
        const msg = cause instanceof Error ? cause.message : String(cause)
        const lower = msg.toLowerCase()
        let code: RemoteScreenErrorCode = 'connection_failed'
        if (lower.includes('self') || lower.includes('serverid')) {
          code = 'self_mirror'
        } else if (lower.includes('unknown remote host')) {
          code = 'host_unknown'
        } else if (lower.includes('401') || lower.includes('auth')) {
          code = 'auth_required'
        }
        setConnectionState('error')
        setErrorCode(code)
        setErrorMessageText(msg)
      })

    return () => {
      cancelled = true
      unsubscribe()
      closePeerConnection()
      const sid = activeSid ?? sessionIdRef.current
      sessionIdRef.current = null
      pendingJpegRef.current = null
      if (sid) {
        void bridge.disconnect(sid).catch(() => {})
      }
    }
  }, [
    closePeerConnection,
    currentViewSize,
    flushJpegQueue,
    handleHostMessage,
    hostId,
    reconnectToken,
  ])

  // Report WebRTC decoded frames to host (for 1.5s HEVC 4:4:4 fallback check).
  useEffect(() => {
    const timer = window.setInterval(() => {
      const pc = pcRef.current
      const sid = sessionIdRef.current
      if (!pc || !sid || pc.connectionState !== 'connected') return
      void pc
        .getStats()
        .then((report) => {
          let framesDecoded = 0
          report.forEach((stat) => {
            if (
              stat.type === 'inbound-rtp' &&
              (stat as { kind?: string }).kind === 'video'
            ) {
              const decoded = (stat as { framesDecoded?: number }).framesDecoded
              if (typeof decoded === 'number' && decoded > framesDecoded) {
                framesDecoded = decoded
              }
            }
          })
          if (framesDecoded > lastDecodedFramesRef.current) {
            lastDecodedFramesRef.current = framesDecoded
            lastActivityAtRef.current = Date.now()
            sendOverWs({ type: 'rtc_quality', framesDecoded })
          }
        })
        .catch(() => {})
    }, RTC_STATS_POLL_MS)
    return () => window.clearInterval(timer)
  }, [sendOverWs])

  // 6s pulse stall watchdog -> triggers soft reconnect automatically.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (connectionState !== 'connected') return
      if (
        isPulseStalled({
          connected: true,
          lastActivityAtMs: lastActivityAtRef.current,
          nowMs: Date.now(),
          stallTimeoutMs: SCREEN_STALL_TIMEOUT_MS,
        })
      ) {
        lastActivityAtRef.current = null
        sendOverWs({ type: 'rtc_stop', reason: 'pulse_stall' })
        setReconnectToken((n) => n + 1)
      }
    }, PULSE_WATCHDOG_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [connectionState, sendOverWs])

  // Throttle to 5fps when Electron window goes into background/hidden state.
  useEffect(() => {
    const onVisibility = () => {
      if (!sessionIdRef.current || connectionState !== 'connected') return
      const hidden = document.visibilityState === 'hidden'
      sendOverWs({
        type: 'rtc_quality',
        background: hidden,
        ...(!hidden
          ? {
              view: currentViewSize(),
              quality: SCREEN_QUALITY_PRESETS[qualityPresetRef.current],
            }
          : {}),
      })
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [connectionState, currentViewSize, sendOverWs])

  // Sync audio mute state to <audio> element.
  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.muted = audioMuted
    }
  }, [audioMuted, audioRef])

  const setQualityPreset = useCallback(
    (next: DesktopQualityPresetId) => {
      setQualityPresetState(next)
      sendOverWs({
        type: 'rtc_quality',
        view: currentViewSize(),
        quality: SCREEN_QUALITY_PRESETS[next],
        background: false,
      })
    },
    [currentViewSize, sendOverWs],
  )

  const syncLocalClipboardToRemote = useCallback(async () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) {
      return
    }
    try {
      const text = await navigator.clipboard.readText()
      if (text && text !== lastRemoteClipboardRef.current) {
        lastRemoteClipboardRef.current = text
        sendInput({ type: 'clipboard', text })
      }
    } catch {
      // Clipboard read can be blocked when unfocused; ignore quietly.
    }
  }, [sendInput])

  const reconnect = useCallback(() => {
    setReconnectToken((n) => n + 1)
  }, [])

  const showsLiveVideo = shouldShowLiveVideo(videoLayer)

  return {
    connectionState,
    errorCode,
    errorMessageText,
    hostName,
    status,
    windows,
    liveStats,
    qualityPreset,
    audioMuted,
    showsLiveVideo,
    hasJpegFrame,
    unlockFeedback,
    setQualityPreset,
    setAudioMuted,
    reconnect,
    sendOverWs,
    sendUnlock,
    sendInput,
    sendMotion,
    currentMotionIntervalMs,
    syncLocalClipboardToRemote,
  }
}
