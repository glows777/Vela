/**
 * Right-aligned `248px`-track 5-engine / Model / Effort picker for
 * `Project Settings › General`, reusing Vela's `HerdrModelList`,
 * `ThinkingSlider`, `AgentIcon`, and `herdr-model-picker-styles`.
 */

import { ChevronDown, ChevronsUpDown } from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { HerdrModelChoice, HerdrSnapshot } from '../../shared/herdr.ts'
import type {
  ProjectEngineId,
  ProjectEngineTarget,
} from '../../shared/projects.ts'
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import { ThinkingSlider } from '../components/thinking-slider.tsx'
import {
  HerdrModelList,
  localizeHerdrEffort,
} from '../herdr/herdr-model-list.tsx'
import { pickerStyles } from '../herdr/herdr-model-picker-styles.ts'
import { getHerdrBridge } from '../herdr/herdr-store.ts'
import { filterHerdrModels } from '../herdr/use-herdr-model.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { useAnchoredPopover } from '../ui/dialog.tsx'
import { Select } from '../ui/select.tsx'
import { vela } from '../vela.ts'

const PROJECT_ENGINES: readonly ProjectEngineId[] = [
  'claude',
  'codex',
  'agy',
  'pi',
  'vela',
]

const DEFAULT_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'max']

export function ProjectEngineModelPicker({
  roleId,
  value,
  herdrSnapshot,
  disabled,
  onChange,
}: {
  roleId: 'coordinator' | 'defaultThread'
  value: ProjectEngineTarget
  herdrSnapshot?: HerdrSnapshot
  disabled?: boolean
  onChange: (next: ProjectEngineTarget) => void
}) {
  const { t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const pop = useAnchoredPopover()
  const inputId = useId()
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const [models, setModels] = useState<HerdrModelChoice[]>([])
  const [loading, setLoading] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(-1)
  const [customModel, setCustomModel] = useState(value.model ?? '')

  useEffect(() => {
    setCustomModel(value.model ?? '')
  }, [value.model])

  const matchingLiveAddress = useMemo(() => {
    const terms = herdrSnapshot?.terminals ?? []
    const match = terms.find(
      (term) =>
        term.state === 'live' &&
        (term.engine === value.engine ||
          term.status?.app?.startsWith(value.engine)),
    )
    return match?.address ?? null
  }, [herdrSnapshot?.terminals, value.engine])

  useEffect(() => {
    if (!pop.open) return
    let cancelled = false
    setLoading(true)
    setQuery('')
    setActiveIndex(-1)

    const loadCatalog = async (): Promise<HerdrModelChoice[]> => {
      if (value.engine === 'vela' && vela?.modelsConfig?.listVelaModels) {
        const list = await vela.modelsConfig.listVelaModels().catch(() => [])
        if (list.length > 0) return list
      }
      const herdr = getHerdrBridge()
      if (matchingLiveAddress && herdr?.getModelControl) {
        const ctrl = await herdr
          .getModelControl(matchingLiveAddress, false)
          .catch(() => null)
        if (ctrl?.models?.length) return ctrl.models
      }
      if (vela?.driverModels) {
        const res = await vela.driverModels(value.engine).catch(() => null)
        if (res?.models?.length) {
          return res.models.map((item) => ({
            id: item.id,
            label: item.name || item.id,
            efforts: res.thinkingLevels,
          }))
        }
      }
      return []
    }

    void loadCatalog()
      .then((list) => {
        if (!cancelled) setModels(list)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [pop.open, value.engine, matchingLiveAddress])

  const filteredModels = useMemo(
    () => filterHerdrModels(models, query),
    [models, query],
  )
  const selectedChoice = models.find((m) => m.id === value.model)
  const availableEfforts =
    selectedChoice?.efforts && selectedChoice.efforts.length > 0
      ? selectedChoice.efforts
      : DEFAULT_EFFORTS

  const commitModel = (modelId: string | undefined) => {
    const clean = modelId?.trim() || undefined
    onChange({
      engine: value.engine,
      ...(clean ? { model: clean } : {}),
      ...(value.effort ? { effort: value.effort } : {}),
    })
  }

  const commitEffort = (effort: string | undefined) => {
    const clean = effort?.trim().toLowerCase() || undefined
    onChange({
      engine: value.engine,
      ...(value.model ? { model: value.model } : {}),
      ...(clean ? { effort: clean } : {}),
    })
  }

  const modelButtonText =
    selectedChoice?.label ||
    value.model ||
    t('projects.v2.settings.defaultModel')
  const effortText = value.effort
    ? localizeHerdrEffort(value.effort, t)
    : t('projects.v2.settings.defaultEffort')

  return (
    <div
      className="flex items-center gap-1.5 w-[248px] flex-none"
      data-settings-engine-picker={roleId}
    >
      <div className="w-[116px] flex-none">
        <Select
          label={t('projects.v2.settings.engineAria')}
          value={value.engine}
          disabled={disabled}
          options={PROJECT_ENGINES.map((id) => ({
            value: id,
            label: agentDisplayName(id),
            icon: <AgentIcon engine={id} size={13} />,
          }))}
          onChange={(nextEngine) =>
            onChange({
              engine: nextEngine as ProjectEngineId,
              ...(value.effort ? { effort: value.effort } : {}),
            })
          }
        />
      </div>

      <div ref={pop.wrapRef} className="relative flex-1 min-w-0">
        <button
          type="button"
          disabled={disabled}
          aria-haspopup="dialog"
          aria-expanded={pop.open}
          aria-label={t('projects.v2.settings.modelPickerAria')}
          data-settings-model-trigger={roleId}
          title={`${agentDisplayName(value.engine)} · ${modelButtonText} · ${effortText}`}
          className="flex items-center justify-between gap-1 w-full h-[34px] px-2.5 rounded-[9px] border border-paper-edge bg-canvas text-ink text-[12.5px] cursor-default hover:border-border-strong disabled:opacity-45"
          onClick={() => pop.setOpen((prev) => !prev)}
        >
          <span className="truncate min-w-0">
            {value.model ? modelButtonText : effortText}
          </span>
          {value.model ? (
            <ChevronsUpDown
              size={12}
              className="flex-none text-subtle"
              aria-hidden="true"
            />
          ) : (
            <ChevronDown
              size={12}
              className="flex-none text-subtle"
              aria-hidden="true"
            />
          )}
        </button>

        {pop.present ? (
          <div
            ref={pop.contentRef}
            role="dialog"
            aria-label={t('projects.v2.settings.modelPickerAria')}
            data-overlay-layer="popover"
            data-state={pop.open ? 'open' : 'closed'}
            aria-hidden={!pop.open || undefined}
            inert={!pop.open}
            className={cn(
              'vela-dropdown origin-top-right absolute right-0 top-[calc(100%+6px)] z-50 w-[296px] p-3 rounded-[13px] border border-paper-edge bg-popover backdrop-blur-[18px] shadow-popover flex flex-col gap-2.5',
            )}
          >
            {loading ? (
              <div className="py-2 text-[12px] text-subtle">
                {t('herdr.model.loading')}
              </div>
            ) : models.length > 0 ? (
              <HerdrModelList
                open={pop.open}
                models={filteredModels}
                totalCount={models.length}
                selectedId={value.model ?? null}
                hasSearch={models.length > 6}
                query={query}
                onQueryChange={setQuery}
                activeIndex={activeIndex}
                onActiveIndexChange={setActiveIndex}
                disabled={Boolean(disabled)}
                reduced={reduced}
                searchRef={searchRef}
                listRef={listRef}
                onSelect={(modelId) => {
                  commitModel(modelId)
                  pop.setOpen(false)
                }}
              />
            ) : (
              <div className="flex flex-col gap-1.5">
                <label htmlFor={inputId} className={pickerStyles.heading}>
                  <span>{t('herdr.model.heading')}</span>
                </label>
                <input
                  id={inputId}
                  type="text"
                  value={customModel}
                  placeholder={t('projects.v2.settings.modelCustomPlaceholder')}
                  className="w-full h-[30px] px-2.5 rounded-[8px] border border-paper-edge bg-canvas text-ink font-mono text-[12px] outline-none focus:border-border-strong"
                  onChange={(e) => setCustomModel(e.target.value)}
                  onBlur={() => {
                    if ((customModel.trim() || undefined) !== value.model) {
                      commitModel(customModel)
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      commitModel(customModel)
                      pop.setOpen(false)
                    }
                  }}
                />
              </div>
            )}

            <div className="pt-1 border-t border-t-hairline">
              <ThinkingSlider
                levels={availableEfforts}
                value={value.effort}
                disabled={Boolean(disabled)}
                onChange={(level) => commitEffort(level)}
              />
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}
