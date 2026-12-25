import { useI18n } from '../i18n.tsx'
import { ComposerListbox, composerListboxStyles } from './composer-listbox.tsx'
import type {
  SlashCommandCategory,
  SlashCommandItem,
} from './slash-commands.ts'

const SLASH_CATEGORY_KEYS: Readonly<
  Record<
    SlashCommandCategory,
    | 'chat.slash.category.session'
    | 'chat.slash.category.model'
    | 'chat.slash.category.info'
    | 'chat.slash.category.skill'
    | 'chat.slash.category.prompt'
    | 'chat.slash.category.extension'
    | 'chat.slash.category.app'
    | 'chat.slash.category.builtin'
    | 'chat.slash.category.terminal'
  >
> = {
  session: 'chat.slash.category.session',
  model: 'chat.slash.category.model',
  info: 'chat.slash.category.info',
  skill: 'chat.slash.category.skill',
  prompt: 'chat.slash.category.prompt',
  extension: 'chat.slash.category.extension',
  app: 'chat.slash.category.app',
  builtin: 'chat.slash.category.builtin',
  terminal: 'chat.slash.category.terminal',
}

/** Floating `/` autocomplete menu anchored above the composer. */
export function SlashMenu({
  open = true,
  items,
  activeIndex,
  onHover,
  onSelect,
}: {
  open?: boolean
  items: readonly SlashCommandItem[]
  activeIndex: number
  onHover: (index: number) => void
  onSelect: (item: SlashCommandItem) => void
}) {
  const { t } = useI18n()

  return (
    <ComposerListbox
      open={open}
      ariaLabel={t('chat.composer.slashAria')}
      items={items}
      activeIndex={activeIndex}
      itemAttr="data-slash-idx"
      getKey={(item) => item.name}
      onHover={onHover}
      onSelect={onSelect}
      renderItem={(item) => (
        <>
          <span className={composerListboxStyles.left}>
            <span className={composerListboxStyles.name}>/{item.name}</span>
            {item.argumentHint ? (
              <span className={composerListboxStyles.hint}>
                {item.argumentHint}
              </span>
            ) : null}
            <span className={composerListboxStyles.desc}>
              {item.description}
            </span>
          </span>
          <span className={composerListboxStyles.cat}>
            {t(SLASH_CATEGORY_KEYS[item.category])}
          </span>
        </>
      )}
    />
  )
}
