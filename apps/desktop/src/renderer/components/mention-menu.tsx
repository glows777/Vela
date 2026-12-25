import { useI18n } from '../i18n.tsx'
import { ComposerListbox, composerListboxStyles } from './composer-listbox.tsx'
import type { MentionOption, MentionSigil } from './mention-trigger.ts'

/**
 * Floating inline `@` workspace file & `$` Codex skill completion menu
 * anchored above `<Composer />`, reusing `SlashMenu`'s `.vela-slash-menu`
 * surface and `useListboxHighlight` spring tracking.
 */
export function MentionMenu({
  open,
  sigil,
  items,
  loading = false,
  activeIndex,
  onHover,
  onSelect,
}: {
  open: boolean
  sigil: MentionSigil
  items: readonly MentionOption[]
  loading?: boolean
  activeIndex: number
  onHover: (index: number) => void
  onSelect: (item: MentionOption) => void
}) {
  const { t } = useI18n()
  const ariaLabel =
    sigil === '$' ? t('chat.mention.skillsAria') : t('chat.mention.filesAria')
  const statusText =
    loading && items.length === 0 ? t('chat.mention.searching') : undefined

  return (
    <ComposerListbox
      open={open}
      ariaLabel={ariaLabel}
      items={items}
      activeIndex={activeIndex}
      itemAttr="data-mention-idx"
      getKey={(item) => `${item.kind}:${item.value}`}
      onHover={onHover}
      onSelect={onSelect}
      statusText={statusText}
      renderItem={(item) =>
        item.kind === 'file' ? (
          <>
            <span className={composerListboxStyles.left}>
              <span className={composerListboxStyles.name}>@{item.name}</span>
              {item.dir ? (
                <span className={composerListboxStyles.desc}>{item.dir}</span>
              ) : null}
            </span>
            <span className={composerListboxStyles.cat}>
              {t('chat.mention.fileBadge')}
            </span>
          </>
        ) : (
          <>
            <span className={composerListboxStyles.left}>
              <span className={composerListboxStyles.name}>${item.value}</span>
              {item.description ? (
                <span className={composerListboxStyles.desc}>
                  {item.description}
                </span>
              ) : null}
            </span>
            <span className={composerListboxStyles.cat}>
              {t('chat.mention.skillBadge')}
            </span>
          </>
        )
      }
    />
  )
}
