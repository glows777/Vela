/**
 * Compact Paper & Ink `Skill Auto-Extraction` settings group inside
 * `Settings › Agents & Models`: enable/disable toggle, minimum tool calls
 * integer stepper (`3–15`, default `5`), and opt-in auto-save toggle.
 */

import { Minus, Plus } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { DesktopPreferences, SettingsState } from '../../shared/bridge.ts'
import {
  clampSkillExtractionMinToolCalls,
  SKILL_EXTRACTION_DEFAULT_MIN_TOOL_CALLS,
} from '../../shared/herdr-skill-extraction.ts'
import { savePreferences } from '../desktop-store.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { Switch } from '../ui/switch.tsx'
import { TurningText } from '../ui/turning-text.tsx'
import { styles } from './settings-page-styles.ts'

const MIN_TOOL_CALLS_FLOOR = 3
const MIN_TOOL_CALLS_CEIL = 15

export function SkillExtractionSection({
  settings,
  highlightRowId,
}: {
  settings: SettingsState
  highlightRowId?: string | null
}) {
  const { t } = useI18n()
  const enabled = settings.skillExtractionEnabled !== false
  const minToolCalls = clampSkillExtractionMinToolCalls(
    settings.skillExtractionMinToolCalls ??
      SKILL_EXTRACTION_DEFAULT_MIN_TOOL_CALLS,
  )
  const autoSave = settings.skillExtractionAutoSave === true
  const utilityOff = settings.utilityModel === 'off'

  const [draftMinTools, setDraftMinTools] = useState(String(minToolCalls))
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [errorText, setErrorText] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const savingRef = useRef(false)
  const minToolCallsRef = useRef(minToolCalls)
  minToolCallsRef.current = minToolCalls
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )

  useEffect(() => {
    setDraftMinTools(String(minToolCalls))
  }, [minToolCalls])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current)
    }
  }, [])

  const persistPatch = async (patch: Partial<DesktopPreferences>) => {
    if (savingRef.current) return
    savingRef.current = true
    setSaving(true)
    setErrorText(null)
    try {
      await savePreferences(patch)
      if (!mountedRef.current) return
      setFeedback(t('settings.skillExtraction.savedFeedback'))
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current)
      feedbackTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setFeedback(null)
      }, 1500)
    } catch (cause) {
      if (mountedRef.current) {
        setDraftMinTools(String(minToolCallsRef.current))
        setErrorText(errorMessage(cause))
      }
    } finally {
      savingRef.current = false
      if (mountedRef.current) setSaving(false)
    }
  }

  const commitMinToolCalls = (rawValue: number) => {
    const clamped = clampSkillExtractionMinToolCalls(rawValue)
    setDraftMinTools(String(clamped))
    if (clamped === minToolCalls) return
    void persistPatch({ skillExtractionMinToolCalls: clamped })
  }

  const commitDraftMinToolCalls = () => {
    const parsed = Number.parseInt(draftMinTools.trim(), 10)
    if (!Number.isFinite(parsed)) {
      setDraftMinTools(String(minToolCalls))
      return
    }
    commitMinToolCalls(parsed)
  }

  return (
    <>
      <div className={styles.groupHeadRow}>
        <p className={cn(styles.groupLabel, 'm-0')}>
          <TurningText
            text={t('settings.skillExtraction.group')}
            delayMs={60}
          />
        </p>
        {feedback ? (
          <output className={styles.microFeedback}>{feedback}</output>
        ) : null}
      </div>

      {errorText ? (
        <div
          className="m-0 py-[9px] px-[12px] rounded-[8px] bg-accent-soft text-accent-ink text-[length:var(--vela-text-xs)] leading-[1.45]"
          role="alert"
        >
          {errorText}
        </div>
      ) : null}

      <div data-skill-extraction-section="true" className={styles.card}>
        <div
          id="row-skill-extraction"
          data-skill-extraction-enabled-row="true"
          data-search-hit={
            highlightRowId === 'row-skill-extraction' ? 'true' : undefined
          }
          className={styles.cardRow}
        >
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              label={t('settings.skillExtraction.enabledLabel')}
              checked={enabled}
              disabled={saving}
              onCheckedChange={(checked) =>
                void persistPatch({ skillExtractionEnabled: checked })
              }
            />
            <span className={styles.cardSub}>
              {t('settings.skillExtraction.enabledSub')}
            </span>
            {enabled && utilityOff ? (
              <span
                data-skill-extraction-utility-off-hint="true"
                className="text-[length:var(--vela-text-xs)] leading-[1.4] text-muted"
              >
                {t('settings.skillExtraction.utilityOffHint')}
              </span>
            ) : null}
          </div>
        </div>

        <div
          id="row-skill-extraction-min-tools"
          data-skill-extraction-min-tools-row="true"
          data-search-hit={
            highlightRowId === 'row-skill-extraction-min-tools'
              ? 'true'
              : undefined
          }
          className={cn(styles.cardRow, !enabled && 'opacity-55')}
        >
          <div className={styles.cardMain}>
            <label
              className={styles.cardTitle}
              htmlFor="settings-skill-extraction-min-tools"
            >
              {t('settings.skillExtraction.minToolCallsLabel')}
            </label>
            <span className={styles.cardSub}>
              {t('settings.skillExtraction.minToolCallsSub')}
            </span>
          </div>
          <div className="flex flex-none items-center justify-end">
            <div className="inline-flex h-[28px] items-center overflow-hidden rounded-[8px] border-[0.5px] border-border-strong bg-canvas">
              <button
                type="button"
                data-skill-extraction-min-dec="true"
                aria-label={t(
                  'settings.skillExtraction.minToolCallsDecreaseAria',
                )}
                disabled={
                  !enabled || saving || minToolCalls <= MIN_TOOL_CALLS_FLOOR
                }
                className="grid h-full w-[28px] place-items-center border-0 border-r-[0.5px] border-r-hairline bg-transparent text-muted cursor-default transition-colors duration-micro ease-standard hover:not-disabled:bg-menu-hover hover:not-disabled:text-ink disabled:opacity-40"
                onClick={() => commitMinToolCalls(minToolCalls - 1)}
              >
                <Minus size={12} aria-hidden="true" />
              </button>
              <input
                id="settings-skill-extraction-min-tools"
                data-skill-extraction-min-input="true"
                type="number"
                inputMode="numeric"
                min={MIN_TOOL_CALLS_FLOOR}
                max={MIN_TOOL_CALLS_CEIL}
                step={1}
                disabled={!enabled || saving}
                value={draftMinTools}
                aria-label={t('settings.skillExtraction.minToolCallsLabel')}
                className="h-full w-[48px] border-0 bg-transparent px-1 text-center font-mono text-[12.5px] font-medium tabular-nums text-ink outline-none selectable [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                onChange={(event) => setDraftMinTools(event.target.value)}
                onBlur={commitDraftMinToolCalls}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.currentTarget.blur()
                  }
                }}
              />
              <button
                type="button"
                data-skill-extraction-min-inc="true"
                aria-label={t(
                  'settings.skillExtraction.minToolCallsIncreaseAria',
                )}
                disabled={
                  !enabled || saving || minToolCalls >= MIN_TOOL_CALLS_CEIL
                }
                className="grid h-full w-[28px] place-items-center border-0 border-l-[0.5px] border-l-hairline bg-transparent text-muted cursor-default transition-colors duration-micro ease-standard hover:not-disabled:bg-menu-hover hover:not-disabled:text-ink disabled:opacity-40"
                onClick={() => commitMinToolCalls(minToolCalls + 1)}
              >
                <Plus size={12} aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>

        <div
          id="row-skill-extraction-auto-save"
          data-skill-extraction-auto-save-row="true"
          data-search-hit={
            highlightRowId === 'row-skill-extraction-auto-save'
              ? 'true'
              : undefined
          }
          className={cn(styles.cardRow, !enabled && 'opacity-55')}
        >
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              label={t('settings.skillExtraction.autoSaveLabel')}
              checked={autoSave}
              disabled={!enabled || saving}
              onCheckedChange={(checked) =>
                void persistPatch({ skillExtractionAutoSave: checked })
              }
            />
            <span className={styles.cardSub}>
              {t('settings.skillExtraction.autoSaveSub')}
            </span>
          </div>
        </div>
      </div>
    </>
  )
}
