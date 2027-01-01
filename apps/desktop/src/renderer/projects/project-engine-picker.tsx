/**
 * Right-aligned `248px`-track 5-engine / Model / Effort picker for
 * `Project Settings › General`, reusing `HerdrModelList`, `ThinkingSlider`,
 * `AgentIcon`, and native top-layer `<dialog popover="auto">`.
 */

import { ChevronDown, ChevronsUpDown } from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { HerdrModelChoice, HerdrSnapshot } from '../../shared/herdr.ts'
import type {
  ProjectEngineId,
  ProjectEngineTarget,
} from '../../shared/projects.ts'
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import { ThinkingSlider } from '../components/thinking-slider.tsx'
import { getHerdrBridge } from '../conversation-chrome/bridge.ts'
import {
  HerdrModelList,
  handleHerdrModelListKeyDown,
  localizeHerdrEffort,
} from '../conversation-chrome/model-list.tsx'
import { pickerStyles } from '../conversation-chrome/model-picker-styles.ts'
import { filterHerdrModels } from '../conversation-chrome/use-model-control.ts'
import { useI18n } from '../i18n.tsx'
import { Select } from '../ui/select.tsx'
import { vela } from '../vela.ts'
import { PROJECT_ENGINE_IDS } from './project-dialog-footer.tsx'

const DEFAULT_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'max']

const MODEL_POPOVER_CLASS =
  'vela-popover fixed mx-0 my-[6px] h-fit w-[min(312px,calc(100dvw-24px))] max-w-[calc(100dvw-24px)] max-h-[min(380px,calc(100dvh-24px))] overflow-y-auto overscroll-contain rounded-[13px] border border-paper-edge bg-popover p-3 text-ink shadow-popover backdrop-blur-[24px] backdrop-saturate-[1.6] origin-top-right [position-area:block-end_span-inline-start] [position-try-fallbacks:flip-block,flip-inline,flip-block_flip-inline] [justify-self:end] flex-col gap-2.5 [&:popover-open]:flex [scrollbar-width:thin] [scrollbar-color:var(--vela-sidebar-selected)_transparent]'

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
  const popId = useId()
  const inputId = useId()
  const popRef = useRef<HTMLDialogElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const [open, setOpen] = useState(false)
  const [models, setModels] = useState<HerdrModelChoice[]>([])
  const [loading, setLoading] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(-1)
  const [customModel, setCustomModel] = useState(value.model ?? '')

  useEffect(() => {
    setCustomModel(value.model ?? '')
  }, [value.model])

  const matchingLiveAddress = useMemo(
    () =>
      (herdrSnapshot?.terminals ?? []).find(
        (term) =>
          term.state === 'live' &&
          (term.engine === value.engine ||
            term.status?.app?.startsWith(value.engine)),
      )?.address ?? null,
    [herdrSnapshot?.terminals, value.engine],
  )

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setQuery('')
    setActiveIndex(-1)
    void (async (): Promise<HerdrModelChoice[]> => {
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
      return []
    })()
      .then((list) => {
        if (!cancelled) setModels(list)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, value.engine, matchingLiveAddress])

  const filteredModels = useMemo(
    () => filterHerdrModels(models, query),
    [models, query],
  )
  const hasSearch = models.length > 6
  const selectedChoice = models.find((m) => m.id === value.model)
  const availableEfforts = selectedChoice?.efforts?.length
    ? selectedChoice.efforts
    : DEFAULT_EFFORTS

  const closePopover = () => {
    if (popRef.current?.matches(':popover-open')) popRef.current.hidePopover()
  }

  const commitTarget = (patch: {
    model?: string | undefined
    effort?: string | undefined
  }) => {
    const model =
      'model' in patch ? patch.model?.trim() || undefined : value.model
    const effort =
      'effort' in patch
        ? patch.effort?.trim().toLowerCase() || undefined
        : value.effort
    onChange({
      engine: value.engine,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    })
  }

  const handleDialogKeyDown = (
    event: ReactKeyboardEvent<HTMLDialogElement>,
  ) => {
    if (event.nativeEvent.isComposing || event.key === 'Process') return
    handleHerdrModelListKeyDown(event, {
      filteredModels,
      activeIndex,
      hasSearch,
      dialogEl: popRef.current,
      searchEl: searchRef.current,
      listEl: listRef.current,
      onActiveIndexChange: setActiveIndex,
      onSelect: (id) => {
        commitTarget({ model: id })
        closePopover()
      },
    })
  }

  const modelButtonText =
    selectedChoice?.label || value.model || t('projects.settings.defaultModel')
  const effortText = value.effort
    ? localizeHerdrEffort(value.effort, t)
    : t('projects.settings.defaultEffort')

  return (
    <div
      className="flex items-center gap-1.5 w-[248px] flex-none"
      data-settings-engine-picker={roleId}
    >
      <div className="w-[116px] flex-none">
        <Select
          label={t('projects.settings.engineAria')}
          value={value.engine}
          disabled={disabled}
          options={PROJECT_ENGINE_IDS.map((id) => ({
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

      <div className="relative flex-1 min-w-0">
        <button
          type="button"
          disabled={disabled}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={popId}
          popoverTarget={popId}
          aria-label={t('projects.settings.modelPickerAria')}
          data-settings-model-trigger={roleId}
          title={`${agentDisplayName(value.engine)} · ${modelButtonText} · ${effortText}`}
          className="flex items-center justify-between gap-1 w-full h-[34px] px-2.5 rounded-[9px] border border-paper-edge bg-canvas text-ink text-[12.5px] cursor-default hover:border-border-strong disabled:opacity-45"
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

        <dialog
          ref={popRef}
          id={popId}
          popover="auto"
          aria-label={t('projects.settings.modelPickerAria')}
          data-settings-model-popover={roleId}
          className={MODEL_POPOVER_CLASS}
          onKeyDown={handleDialogKeyDown}
          onBeforeToggle={(event) => {
            if (event.newState !== 'open') return
            setQuery('')
            setActiveIndex(-1)
          }}
          onToggle={(event) => setOpen(event.newState === 'open')}
        >
          {loading ? (
            <div className="py-2 text-[12px] text-subtle">
              {t('herdr.model.loading')}
            </div>
          ) : models.length > 0 ? (
            <HerdrModelList
              open={open}
              models={filteredModels}
              totalCount={models.length}
              selectedId={value.model ?? null}
              hasSearch={hasSearch}
              query={query}
              onQueryChange={setQuery}
              activeIndex={activeIndex}
              onActiveIndexChange={setActiveIndex}
              disabled={Boolean(disabled)}
              reduced={reduced}
              searchRef={searchRef}
              listRef={listRef}
              onSelect={(modelId) => {
                commitTarget({ model: modelId })
                closePopover()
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
                placeholder={t('projects.settings.modelCustomPlaceholder')}
                className="w-full h-[30px] px-2.5 rounded-[8px] border border-paper-edge bg-canvas text-ink font-mono text-[12px] outline-none focus:border-border-strong"
                onChange={(e) => setCustomModel(e.target.value)}
                onBlur={() => {
                  if ((customModel.trim() || undefined) !== value.model) {
                    commitTarget({ model: customModel })
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    commitTarget({ model: customModel })
                    closePopover()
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
              onChange={(effort) => commitTarget({ effort })}
            />
          </div>
        </dialog>
      </div>
    </div>
  )
}
