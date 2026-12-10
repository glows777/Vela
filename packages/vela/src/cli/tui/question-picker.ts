import {
  matchesKey,
  SelectList,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import type { ExternalQuestion } from '../../runtime/external-question.ts'
import type { WaitForInput } from '../../runtime/wait-for-input.ts'
import { selectListTheme, theme } from './theme.ts'

/** The editor keeps focus so pre-existing drafts and numbered shortcuts still work. */
export class QuestionPicker {
  private readonly list: SelectList
  customAnswer = false

  constructor(
    readonly approvalId: string,
    readonly options: NonNullable<WaitForInput['options']>,
    readonly native: ExternalQuestion['kind'] | undefined,
  ) {
    const items = options.map((option, index) => ({
      value: String(index + 1),
      label: `${index + 1}. ${option.label}${option.recommended ? ' (Recommended)' : ''}`,
    }))
    if (!this.permission)
      items.push({ value: '', label: 'Type another answer…' })
    this.list = new SelectList(items, 6, selectListTheme)
  }

  get permission() {
    return this.native === 'permission'
  }

  render(width: number): string[] {
    if (this.customAnswer)
      return [
        theme.fg(
          'dim',
          truncateToWidth('Type your answer and press Enter.', width),
        ),
      ]
    const lines = this.list.render(width)
    const selected = this.list.getSelectedItem()
    const label = selected?.label
    const description = this.options[Number(selected?.value) - 1]?.description
    if (label && visibleWidth(label) > width - 4)
      lines.push(...wrapTextWithAnsi(label, width))
    if (description)
      lines.push(...wrapTextWithAnsi(theme.fg('muted', description), width))
    lines.push(
      theme.fg(
        'dim',
        truncateToWidth(
          this.permission
            ? '↑↓ navigate · Enter select · type a listed number or name'
            : '↑↓ navigate · Enter select · type a number or reply',
          width,
        ),
      ),
    )
    return lines
  }

  handleInput(
    data: string,
    pinDraft: () => void,
    select: (number: string) => void,
  ): boolean {
    if (this.customAnswer) return false
    if (matchesKey(data, 'enter')) {
      const choice = this.list.getSelectedItem()?.value
      if (choice) select(choice)
      else {
        pinDraft()
        this.customAnswer = true
      }
      return true
    }
    if (!matchesKey(data, 'up') && !matchesKey(data, 'down')) return false
    pinDraft()
    this.list.handleInput(data)
    return true
  }
}
