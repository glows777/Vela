/**
 * Shared local + remote SSH Space / Machine / Folder picker fields used by
 * `NewAgentDialog` and `PrCheckoutDialog`.
 */

import { Folder, Plus } from 'lucide-react'
import { useMemo } from 'react'
import type { HerdrSnapshot } from '../../shared/herdr.ts'
import { Field, Input } from '../components/field.tsx'
import { shortHomePath } from '../format.ts'
import { styles as formStyles } from '../frame/form-dialog-styles.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { Select, type SelectOption } from '../ui/select.tsx'
import {
  CUSTOM_SPACE_VALUE,
  LOCAL_MACHINE_VALUE,
  type NewAgentSpaceOption,
} from './new-agent-spaces.ts'

const remoteDotClass =
  'size-[6px] flex-none rounded-[var(--vela-radius-round)] bg-live-dot'
const machinePillClass =
  'inline-flex items-center gap-[5px] rounded-[var(--vela-radius-pill)] bg-paper px-[7px] py-px text-[11px] font-normal text-muted shadow-[0_0_0_0.5px_var(--vela-line)]'

export function formatHerdrSpacePath(
  folder: string | null,
  machine: string | null,
  homeDir?: string,
): string | undefined {
  if (!folder) return undefined
  return machine === null ? shortHomePath(folder, homeDir) : folder
}

export function HerdrSpaceFolderFields({
  idPrefix,
  spaceLabel,
  spaceNote,
  folderNote,
  includeSpaceBadges = false,
  spaces,
  selectedSpace,
  effectiveSpaceKey,
  machine,
  folder,
  isLocal,
  machines,
  homeDir,
  onSpaceChange,
  onMachineChange,
  onFolderChange,
  onChooseFolder,
}: {
  idPrefix: string
  spaceLabel: string
  spaceNote?: string
  folderNote?: string
  includeSpaceBadges?: boolean
  spaces: readonly NewAgentSpaceOption[]
  selectedSpace?: NewAgentSpaceOption
  effectiveSpaceKey: string
  machine: string
  folder: string
  isLocal: boolean
  machines: HerdrSnapshot['machines']
  homeDir?: string
  onSpaceChange: (key: string) => void
  onMachineChange: (machine: string) => void
  onFolderChange: (folder: string) => void
  onChooseFolder: () => void
}) {
  const { t } = useI18n()
  const isCustomSpace = !selectedSpace

  const spaceOptions = useMemo<SelectOption<string>[]>(() => {
    const existing: SelectOption<string>[] = spaces.map((space) => ({
      value: space.key,
      label: space.name,
      detail: formatHerdrSpacePath(space.folder, space.machine, homeDir),
      ...(includeSpaceBadges
        ? {
            badge: space.empty
              ? t('herdr.newAgent.badgeEmpty')
              : !space.inHerdrDoc
                ? t('herdr.newAgent.badgeFolder')
                : undefined,
          }
        : {}),
      group: space.machineLabel,
      groupIcon:
        space.machine !== null ? (
          <span className={remoteDotClass} />
        ) : undefined,
      icon: (
        <Folder
          size={13}
          className="text-subtle [[data-active]_&]:text-inherit"
        />
      ),
    }))
    return [
      ...existing,
      {
        value: CUSTOM_SPACE_VALUE,
        label: t('herdr.newAgent.customSpaceOption'),
        dividerBefore: existing.length > 0,
        icon: (
          <Plus
            size={13}
            className="text-teal [[data-active]_&]:text-inherit"
          />
        ),
      },
    ]
  }, [spaces, homeDir, includeSpaceBadges, t])

  const machineOptions = useMemo(() => {
    const connectedRemotes = machines
      .filter((m) => m.state === 'connected')
      .map((m) => ({
        value: m.name,
        label: m.host && m.host !== m.name ? `${m.name} (${m.host})` : m.name,
        icon: <span className={remoteDotClass} />,
      }))
    const extras =
      machine !== LOCAL_MACHINE_VALUE &&
      !connectedRemotes.some((m) => m.value === machine)
        ? [
            {
              value: machine,
              label: t('herdr.newAgent.machineOffline', { machine }),
            },
          ]
        : []
    return [
      { value: LOCAL_MACHINE_VALUE, label: t('herdr.newAgent.thisComputer') },
      ...connectedRemotes,
      ...extras,
    ]
  }, [machines, machine, t])

  return (
    <>
      <Field label={spaceLabel} htmlFor={`${idPrefix}-space`} note={spaceNote}>
        <Select
          id={`${idPrefix}-space`}
          label={spaceLabel}
          value={effectiveSpaceKey}
          options={spaceOptions}
          displayLabel={
            selectedSpace
              ? selectedSpace.name
              : t('herdr.newAgent.customSpaceSelected')
          }
          displaySuffix={
            selectedSpace ? (
              <span className={machinePillClass}>
                {selectedSpace.machine !== null ? (
                  <span className={remoteDotClass} aria-hidden="true" />
                ) : null}
                <span>{selectedSpace.machineLabel}</span>
              </span>
            ) : undefined
          }
          menuClassName="w-[anchor-size(width)]"
          onChange={onSpaceChange}
        />
      </Field>

      {isCustomSpace ? (
        <>
          <Field
            label={t('herdr.newAgent.machineLabel')}
            htmlFor={`${idPrefix}-machine`}
          >
            <Select
              id={`${idPrefix}-machine`}
              label={t('herdr.newAgent.machineLabel')}
              value={machine}
              options={machineOptions}
              onChange={onMachineChange}
            />
          </Field>

          <Field
            label={t('herdr.newAgent.folderLabel')}
            htmlFor={`${idPrefix}-folder`}
            note={folderNote}
          >
            <div className={formStyles.row}>
              <Input
                id={`${idPrefix}-folder`}
                className={formStyles.grow}
                value={folder}
                onChange={(event) => onFolderChange(event.target.value)}
                placeholder={isLocal ? '/path/to/repo' : '/srv/app'}
                autoComplete="off"
                spellCheck={false}
              />
              {isLocal ? (
                <Button
                  type="button"
                  variant="secondary"
                  onClick={onChooseFolder}
                >
                  {t('herdr.newAgent.chooseFolder')}
                </Button>
              ) : null}
            </div>
          </Field>
        </>
      ) : null}
    </>
  )
}
