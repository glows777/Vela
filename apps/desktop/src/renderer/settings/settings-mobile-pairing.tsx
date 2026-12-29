import { ChevronRight } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { MobileBridgeState } from '../../shared/mobile-bridge.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { Collapsible } from '../ui/collapsible.tsx'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { renderRichText, richToken } from './rich-text.tsx'
import { styles } from './settings-page-styles.ts'

function QrSvg({ matrix }: { matrix: boolean[][] }) {
  const { t } = useI18n()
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
      aria-label={t('settings.mobile.qrAria')}
    >
      <rect width={size} height={size} fill="#ffffff" />
      <path d={pathData} fill="#141416" />
    </svg>
  )
}

/** SVG QR pairing block with smooth collapsible manual details and two-step token rotation. */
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
  const { t } = useI18n()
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
            {t('settings.mobile.qrEmpty')}
          </div>
        )}

        <div className="flex min-w-[200px] flex-1 flex-col gap-2.5">
          <span className={styles.cardSub}>
            {renderRichText(
              t('settings.mobile.qrInstructions', {
                action: richToken('action'),
              }),
              {
                action: (
                  <strong className="font-semibold text-ink">
                    {t('settings.mobile.qrScanAction')}
                  </strong>
                ),
              },
            )}
          </span>

          <div className="flex flex-wrap items-center gap-1.5">
            {state.pairingUri ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() =>
                  onCopy(
                    'pair-uri',
                    state.pairingUri!,
                    t('settings.mobile.copiedUriFeedback'),
                  )
                }
              >
                <CopyIcon copied={copiedId === 'pair-uri'} size={12} />
                <span>
                  {copiedId === 'pair-uri'
                    ? t('common.action.copied')
                    : t('settings.mobile.copyPairingUri')}
                </span>
              </Button>
            ) : null}

            <Button
              variant="ghost"
              size="sm"
              aria-expanded={manualOpen}
              onClick={() => setManualOpen((open) => !open)}
            >
              <span
                className={styles.disclosureChevron}
                data-open={manualOpen ? 'true' : 'false'}
                aria-hidden="true"
              >
                <ChevronRight size={13} />
              </span>
              <span>
                {manualOpen
                  ? t('settings.mobile.hideManualDetails')
                  : t('settings.mobile.manualDetails')}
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
                  {t('common.action.cancel')}
                </Button>
                <Button
                  variant="danger"
                  size="sm"
                  loading={rotating}
                  disabled={rotating}
                  onClick={onConfirmRotate}
                >
                  {t('settings.mobile.confirmRotate')}
                </Button>
              </div>
            ) : (
              <Button
                variant="ghost"
                size="sm"
                disabled={!loaded || rotating}
                onClick={onAskRotate}
              >
                {t('settings.mobile.rotateToken')}
              </Button>
            )}
          </div>
        </div>
      </div>

      <Collapsible open={manualOpen}>
        <div className="rounded-[9px] border-[0.5px] border-hairline bg-paper px-3 py-2.5">
          <span className={styles.cardSub}>
            {t('settings.mobile.manualHint')}
          </span>
          <div className="mt-2 grid grid-cols-[56px_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-2 text-[12px]">
            <span className="font-medium text-muted">URL</span>
            <span className={styles.monoPath}>
              {state.endpoint || t('settings.mobile.manualUrlPlaceholder')}
            </span>
            <Button
              variant="secondary"
              size="sm"
              disabled={!state.endpoint}
              onClick={() =>
                state.endpoint &&
                onCopy(
                  'manual-url',
                  state.endpoint,
                  t('settings.mobile.copiedUrlFeedback'),
                )
              }
            >
              {copiedId === 'manual-url'
                ? t('common.action.copied')
                : t('common.action.copy')}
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
                {tokenRevealed
                  ? t('settings.mobile.hide')
                  : t('settings.mobile.reveal')}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={!state.token}
                onClick={() =>
                  state.token &&
                  onCopy(
                    'manual-token',
                    state.token,
                    t('settings.mobile.copiedTokenFeedback'),
                  )
                }
              >
                {copiedId === 'manual-token'
                  ? t('common.action.copied')
                  : t('common.action.copy')}
              </Button>
            </div>
          </div>
        </div>
      </Collapsible>
    </div>
  )
}
