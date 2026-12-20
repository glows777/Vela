/**
 * Sub-cards for `Settings › Mobile`: SVG QR pairing (with collapsible manual
 * details and two-step token rotation) and optional Bark / Lark push webhooks.
 */

import { ChevronDown, ChevronRight } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { MobileBridgeState } from '../../shared/mobile-bridge.ts'
import { Input } from '../components/field.tsx'
import { Button } from '../ui/button.tsx'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { Switch } from '../ui/switch.tsx'
import { styles } from './settings-page-styles.ts'

function QrSvg({ matrix }: { matrix: boolean[][] }) {
  const size = matrix.length
  const pathData = useMemo(() => {
    const parts: string[] = []
    for (let r = 0; r < size; r++) {
      const row = matrix[r]
      if (!row) continue
      for (let c = 0; c < size; c++) {
        if (row[c]) parts.push(`M${c},${r}h1v1h-1z`)
      }
    }
    return parts.join('')
  }, [matrix, size])

  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      className="block size-full"
      shapeRendering="crispEdges"
      role="img"
      aria-label="Pairing QR code"
    >
      <rect width={size} height={size} fill="#ffffff" />
      <path d={pathData} fill="#122f30" />
    </svg>
  )
}

export function MobilePairingCard({
  state,
  loaded,
  rotating,
  confirmRotate,
  copiedId,
  onAskRotate,
  onCancelRotate,
  onConfirmRotate,
  onCopy,
}: {
  state: MobileBridgeState
  loaded: boolean
  rotating: boolean
  confirmRotate: boolean
  copiedId: string | null
  onAskRotate: () => void
  onCancelRotate: () => void
  onConfirmRotate: () => void
  onCopy: (id: string, value: string, message: string) => void
}) {
  const [manualOpen, setManualOpen] = useState(false)
  const [tokenRevealed, setTokenRevealed] = useState(false)

  return (
    <>
      <p className={styles.groupLabel}>Pair iPhone</p>
      <div className={styles.card}>
        <div className="grid grid-cols-[184px_minmax(0,1fr)] items-center gap-5 p-4 [@media(width<=600px)]:grid-cols-[minmax(0,1fr)]">
          {state.qrMatrix && state.pairingUri ? (
            <div className="flex size-[184px] items-center justify-center rounded-[12px] bg-[#ffffff] p-3 shadow-[0_0_0_0.5px_rgba(18,47,48,0.14),0_4px_14px_-6px_rgba(12,30,30,0.12)]">
              <QrSvg matrix={state.qrMatrix} />
            </div>
          ) : (
            <div className="flex size-[184px] items-center justify-center rounded-[12px] bg-surface-subtle p-3 text-center text-[12px] leading-[1.45] text-subtle shadow-[inset_0_0_0_0.5px_var(--vela-hairline)]">
              Enable Tailscale HTTPS above to generate your pairing QR code.
            </div>
          )}

          <div className="flex min-w-0 flex-col gap-2.5">
            <p className="m-0 text-[14.5px] font-semibold text-ink">
              Scan with Vela on iPhone
            </p>
            <ol className="m-0 pl-4 text-[12.5px] leading-[1.55] text-muted">
              <li>Make sure Tailscale is connected on your iPhone.</li>
              <li>
                Open <strong>Vela</strong> → tap <strong>Scan QR</strong> on
                onboarding or in Settings.
              </li>
            </ol>

            {state.endpoint && state.pairingUri ? (
              <div className="flex items-center justify-between gap-2 rounded-[7px] border-[0.5px] border-hairline bg-surface-subtle px-2.5 py-[7px]">
                <span className={styles.monoPath}>{state.endpoint}</span>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() =>
                    onCopy('pair-uri', state.pairingUri!, 'Copied pairing URI.')
                  }
                >
                  <CopyIcon copied={copiedId === 'pair-uri'} size={12} />
                  <span>{copiedId === 'pair-uri' ? 'Copied' : 'Copy URI'}</span>
                </Button>
              </div>
            ) : null}

            <div className="mt-0.5 flex w-full items-center justify-between gap-2">
              <button
                type="button"
                className="inline-flex items-center gap-1 border-0 bg-transparent p-0 text-[12px] font-medium text-muted hover:text-ink"
                aria-expanded={manualOpen}
                onClick={() => setManualOpen((open) => !open)}
              >
                {manualOpen ? (
                  <ChevronDown size={13} aria-hidden="true" />
                ) : (
                  <ChevronRight size={13} aria-hidden="true" />
                )}
                <span>
                  {manualOpen ? 'Hide manual details' : 'Manual details'}
                </span>
              </button>

              {confirmRotate ? (
                <div className={styles.rowActions}>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={rotating}
                    onClick={onCancelRotate}
                  >
                    Cancel
                  </Button>
                  <Button
                    variant="danger"
                    size="sm"
                    loading={rotating}
                    disabled={rotating}
                    onClick={onConfirmRotate}
                  >
                    Confirm rotate
                  </Button>
                </div>
              ) : (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!loaded || rotating}
                  onClick={onAskRotate}
                >
                  Rotate token
                </Button>
              )}
            </div>
          </div>
        </div>

        {manualOpen ? (
          <div className="border-t-[0.5px] border-t-hairline bg-surface-subtle px-[14px] py-[10px]">
            <span className={styles.cardSub}>
              Use Manual pairing in Vela iOS if the camera cannot scan your
              display.
            </span>
            <div className="mt-2 grid grid-cols-[56px_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-2 text-[12px]">
              <span className="font-medium text-muted">URL</span>
              <span className={styles.monoPath}>
                {state.endpoint || 'Configure Tailscale HTTPS first'}
              </span>
              <Button
                variant="secondary"
                size="sm"
                disabled={!state.endpoint}
                onClick={() =>
                  state.endpoint &&
                  onCopy('manual-url', state.endpoint, 'Copied URL.')
                }
              >
                {copiedId === 'manual-url' ? 'Copied' : 'Copy'}
              </Button>

              <span className="font-medium text-muted">Token</span>
              <span className={styles.monoPath}>
                {tokenRevealed && state.token
                  ? state.token
                  : '••••••••••••••••••••••••••••••••'}
              </span>
              <div className={styles.rowActions}>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!state.token}
                  onClick={() => setTokenRevealed((shown) => !shown)}
                >
                  {tokenRevealed ? 'Hide' : 'Reveal'}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!state.token}
                  onClick={() =>
                    state.token &&
                    onCopy('manual-token', state.token, 'Copied bearer token.')
                  }
                >
                  {copiedId === 'manual-token' ? 'Copied' : 'Copy'}
                </Button>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </>
  )
}

export function MobileNotificationsCard({
  loaded,
  barkEnabled,
  barkUrl,
  barkDirty,
  larkEnabled,
  larkUrl,
  larkHasSecret,
  larkSecretDraft,
  clearLarkSecret,
  larkDirty,
  savingChannel,
  testingChannel,
  onToggleBark,
  onBarkUrlChange,
  onSaveBark,
  onToggleLark,
  onLarkUrlChange,
  onLarkSecretDraftChange,
  onToggleClearLarkSecret,
  onSaveLark,
  onTestChannel,
}: {
  loaded: boolean
  barkEnabled: boolean
  barkUrl: string
  barkDirty: boolean
  larkEnabled: boolean
  larkUrl: string
  larkHasSecret: boolean
  larkSecretDraft: string
  clearLarkSecret: boolean
  larkDirty: boolean
  savingChannel: 'bark' | 'lark' | null
  testingChannel: 'bark' | 'lark' | null
  onToggleBark: (checked: boolean) => void
  onBarkUrlChange: (value: string) => void
  onSaveBark: () => void
  onToggleLark: (checked: boolean) => void
  onLarkUrlChange: (value: string) => void
  onLarkSecretDraftChange: (value: string) => void
  onToggleClearLarkSecret: () => void
  onSaveLark: () => void
  onTestChannel: (target: 'bark' | 'lark') => void
}) {
  return (
    <>
      <p className={styles.groupLabel}>Push Notifications (Optional)</p>
      <div className={styles.card}>
        <div className="flex flex-col gap-2 px-[14px] py-[11px]">
          <div className="flex items-center justify-between gap-3">
            <div className={styles.cardMain}>
              <span className={styles.cardTitle}>Bark (iOS Push)</span>
              <span className={styles.cardSub}>
                Sends lock-screen alerts with a <code>vela://terminal/…</code>{' '}
                deep link when an agent needs approval or finishes.
              </span>
            </div>
            <Switch
              className="gap-0"
              label=""
              aria-label="Enable Bark push notifications"
              checked={barkEnabled}
              disabled={!loaded || savingChannel !== null}
              onCheckedChange={onToggleBark}
            />
          </div>
          <div className="flex items-center gap-2">
            <Input
              type="url"
              aria-label="Bark push URL"
              className="font-mono text-[12px]"
              value={barkUrl}
              disabled={!loaded || savingChannel !== null}
              placeholder="https://api.day.app/<device-key>"
              onChange={(event) => onBarkUrlChange(event.target.value)}
            />
            <Button
              variant="secondary"
              size="sm"
              loading={testingChannel === 'bark'}
              disabled={
                !loaded ||
                !barkUrl.trim() ||
                savingChannel !== null ||
                testingChannel !== null
              }
              onClick={() => onTestChannel('bark')}
            >
              Test
            </Button>
            <Button
              variant="secondary"
              size="sm"
              loading={savingChannel === 'bark'}
              disabled={
                !loaded ||
                !barkDirty ||
                savingChannel !== null ||
                testingChannel !== null
              }
              onClick={onSaveBark}
            >
              Save
            </Button>
          </div>
        </div>

        <div className="flex flex-col gap-2 border-t-[0.5px] border-t-hairline px-[14px] py-[11px]">
          <div className="flex items-center justify-between gap-3">
            <div className={styles.cardMain}>
              <div className={styles.cardTitle}>
                <span>Lark Bot Webhook</span>
                {larkHasSecret && !clearLarkSecret ? (
                  <span className={styles.badge}>Secret saved</span>
                ) : null}
              </div>
              <span className={styles.cardSub}>
                Optional group bot webhook for turn-complete and approval
                alerts.
              </span>
            </div>
            <Switch
              className="gap-0"
              label=""
              aria-label="Enable Lark bot webhook notifications"
              checked={larkEnabled}
              disabled={!loaded || savingChannel !== null}
              onCheckedChange={onToggleLark}
            />
          </div>
          <div className="flex items-center gap-2">
            <Input
              type="url"
              aria-label="Lark webhook URL"
              className="font-mono text-[12px]"
              value={larkUrl}
              disabled={!loaded || savingChannel !== null}
              placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/…"
              onChange={(event) => onLarkUrlChange(event.target.value)}
            />
            <Button
              variant="secondary"
              size="sm"
              loading={testingChannel === 'lark'}
              disabled={
                !loaded ||
                !larkUrl.trim() ||
                savingChannel !== null ||
                testingChannel !== null
              }
              onClick={() => onTestChannel('lark')}
            >
              Test
            </Button>
            <Button
              variant="secondary"
              size="sm"
              loading={savingChannel === 'lark'}
              disabled={
                !loaded ||
                !larkDirty ||
                savingChannel !== null ||
                testingChannel !== null
              }
              onClick={onSaveLark}
            >
              Save
            </Button>
          </div>
          <div className="flex items-center gap-2">
            <Input
              type="password"
              autoComplete="new-password"
              aria-label="Lark webhook signing secret"
              className="font-mono text-[12px]"
              value={larkSecretDraft}
              disabled={!loaded || savingChannel !== null || clearLarkSecret}
              placeholder={
                clearLarkSecret
                  ? 'Saved signing secret will be cleared on Save'
                  : larkHasSecret
                    ? 'Signing secret saved — leave blank to keep'
                    : 'Optional signing secret (HMAC-SHA256)'
              }
              onChange={(event) => onLarkSecretDraftChange(event.target.value)}
            />
            {larkHasSecret ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={!loaded || savingChannel !== null}
                onClick={onToggleClearLarkSecret}
              >
                {clearLarkSecret ? 'Keep secret' : 'Clear secret'}
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    </>
  )
}
