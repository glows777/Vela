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
      <path d={pathData} fill="#141416" />
    </svg>
  )
}

export function MobilePairingStep({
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
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center gap-4">
        {state.qrMatrix && state.pairingUri ? (
          <div className="flex size-[140px] flex-none items-center justify-center rounded-[10px] bg-[#ffffff] p-2.5 shadow-[0_0_0_0.5px_rgba(0,0,0,0.12)]">
            <QrSvg matrix={state.qrMatrix} />
          </div>
        ) : (
          <div className="flex size-[140px] flex-none items-center justify-center rounded-[10px] bg-surface-subtle p-3 text-center text-[11.5px] leading-[1.45] text-subtle shadow-[inset_0_0_0_0.5px_var(--vela-hairline)]">
            Enable Tailscale HTTPS in Step 2 to generate a QR code.
          </div>
        )}

        <div className="flex min-w-[200px] flex-1 flex-col gap-2.5">
          <span className={styles.cardSub}>
            Open Vela on your iPhone over Tailscale and tap{' '}
            <strong className="font-semibold text-ink">Scan QR</strong>.
          </span>

          <div className="flex flex-wrap items-center gap-1.5">
            {state.pairingUri ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() =>
                  onCopy('pair-uri', state.pairingUri!, 'Copied pairing URI.')
                }
              >
                <CopyIcon copied={copiedId === 'pair-uri'} size={12} />
                <span>
                  {copiedId === 'pair-uri' ? 'Copied' : 'Copy pairing URI'}
                </span>
              </Button>
            ) : null}

            <Button
              variant="ghost"
              size="sm"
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
            </Button>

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
                variant="ghost"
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
        <div className="rounded-[9px] border-[0.5px] border-hairline bg-surface-subtle px-3 py-2.5">
          <span className={styles.cardSub}>
            Enter these details manually in Vela iOS if scanning is unavailable.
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
                  <span className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-subtle">
                    <span
                      className="size-[5px] flex-none rounded-full bg-live-dot"
                      aria-hidden="true"
                    />
                    <span>Secret saved</span>
                  </span>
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
