import { type Component, Container } from '@earendil-works/pi-tui'
import type { ModelMessage } from '../../driver/index.ts'
import type { RunEndStatus } from '../../runtime/events.ts'
import {
  AssistantMessage,
  BashExecution,
  CustomMessageBlock,
  notice,
  ToolBlock,
  UserMessage,
} from './components.ts'
import { ImageRenderer, inlineImage } from './images.ts'
import { TurnFold } from './turn-fold.ts'
import type { LogLevel } from './types.ts'

export interface CustomMessage {
  customType: string
  display?: boolean
}

/**
 * The chat log: what the session produced, in order. A turn's thought and tool calls fold into one line
 * above its answer (see `TurnFold`); this class decides what belongs to that process and what stays on
 * screen, so the session handling above only forwards messages and events.
 */
export class ChatLog {
  readonly container = new Container()
  private readonly turns: TurnFold[] = []
  private readonly tools = new Map<string, ToolBlock>()
  private readonly allTools: ToolBlock[] = []
  private readonly allAssistant: AssistantMessage[] = []
  private readonly allBash: BashExecution[] = []
  /** The turn being written; created by its first thinking or tool call */
  private turn?: TurnFold
  /** Answer text streaming outside the fold; a tool call makes it part of the process */
  private answer?: AssistantMessage
  /** The last text that stayed outside the fold: a turn that ends with one keeps its fold closed */
  private lastAnswer?: AssistantMessage
  /** Thinking of the assistant message being written, inside the fold */
  private thinking?: AssistantMessage
  private readonly streamed = new Map<number, AssistantMessage>()
  private turnsExpanded = false
  /** `!` output the user can expand on its own, outside any turn's fold */
  private bashExpanded = false
  private hideThinking = false

  readonly images: ImageRenderer

  constructor(
    private readonly requestRender: () => void,
    rows = () => 40,
  ) {
    this.images = new ImageRenderer(requestRender, rows)
  }

  /** Drop everything, e.g. when another session opens. */
  clear(): void {
    for (const block of this.allTools) block.stop()
    for (const turn of this.turns) turn.stop()
    this.images.reset()
    this.container.clear()
    this.tools.clear()
    this.streamed.clear()
    this.allTools.length = 0
    this.allAssistant.length = 0
    this.allBash.length = 0
    this.turns.length = 0
    this.turn = undefined
    this.answer = undefined
    this.lastAnswer = undefined
    this.thinking = undefined
  }

  addNotice(text: string, level: LogLevel | 'dim' = 'info', raw = false): void {
    const trimmed = text.replace(/^\n+|\n+$/g, '')
    if (!trimmed.trim()) return
    this.container.addChild(notice(trimmed, level, raw))
    this.requestRender()
  }

  /** Add a block the log does not manage (a dialog's output, a queued message line, ...) */
  add(child: Component): void {
    this.container.addChild(child)
  }

  // ---------------------------------------------------------------- Messages

  /**
   * Draw a session message. Live user messages always show; assistant messages only in history, where their
   * thinking, text and tool calls are replayed in order.
   */
  renderMessage(
    message: ModelMessage,
    history = false,
    custom?: CustomMessage,
  ): void {
    if (message.role === 'user') {
      const { content } = message
      if (custom?.display) {
        const text =
          typeof content === 'string'
            ? content
            : content
                .map((part) =>
                  part.type === 'text'
                    ? part.text
                    : `\n${inlineImage(part)?.label ?? ''}`,
                )
                .join('')
        this.add(new CustomMessageBlock(custom.customType, text))
      } else if (!custom) {
        const block = new UserMessage(content, this.images)
        if (block.children.length) this.add(block)
      }
      // A message that arrives mid-run is a steer: the turn goes on and keeps its fold
      if (history) this.endTurn()
      else this.nextMessage()
      return
    }
    if (!history) return
    if (message.role === 'assistant') {
      this.nextMessage()
      if (typeof message.content === 'string') {
        this.answerText().appendText(message.content)
        return
      }
      for (const part of message.content) {
        if (part.type === 'text') this.answerText().appendText(part.text)
        else if (part.type === 'thinking') {
          // Saved history keeps the thinking but not how long it took
          this.currentTurn().noteThought()
          this.thinkingText().appendThinking(part.text)
        } else if (part.type === 'tool_call')
          this.addTool(part.toolCallId, part.toolName, part.input)
      }
    }
  }

  // ---------------------------------------------------------------- The turn

  appendThinking(delta: string, index = 0): void {
    this.currentTurn().startThinking()
    const block = this.thinkingText()
    this.streamed.set(index, block)
    block.appendThinking(delta)
  }

  appendText(delta: string, index = 0): void {
    this.turn?.stopThinking()
    const block = this.answerText()
    this.streamed.set(index, block)
    block.appendText(delta)
  }

  /** A committed reply can span two sockets. Fill its existing blocks from the durable message. */
  recoverAssistant(
    message: Extract<ModelMessage, { role: 'assistant' }>,
  ): void {
    const parts =
      typeof message.content === 'string'
        ? [{ type: 'text' as const, text: message.content }]
        : message.content
    const contents = new Map<AssistantMessage, string>()
    for (const [index, part] of parts.entries()) {
      if (part.type === 'tool_call') {
        if (!this.hasTool(part.toolCallId))
          this.addTool(part.toolCallId, part.toolName, part.input)
      } else if (part.type === 'text' || part.type === 'thinking') {
        const thinking = part.type === 'thinking'
        if (thinking) this.currentTurn().noteThought()
        const block =
          this.streamed.get(index) ??
          (thinking ? this.thinkingText() : this.answerText())
        const text = (contents.get(block) ?? '') + part.text
        contents.set(block, text)
        block.replaceContent(text, thinking)
      }
    }
  }

  /** The request behind the streaming text failed: that text stays, marked, and a retry starts anew. */
  markFailed(): void {
    const target = this.answer ?? this.lastAnswer
    if (target?.hasContent) target.markFailed()
  }

  /** A new assistant message: the previous one's thinking and answer references end here. */
  nextMessage(): void {
    this.streamed.clear()
    this.turn?.stopThinking()
    this.thinking = undefined
    this.answer = undefined
  }

  /** A failed run shows its error outside the fold, even if the model never wrote an answer. */
  endTurn(status?: RunEndStatus): void {
    if (status === 'failed') this.markFailed()
    this.streamed.clear()
    const turn = this.turn
    this.turn = undefined
    const hasVisibleResult = status === 'failed' || !!this.lastAnswer?.hasText
    this.answer = undefined
    this.lastAnswer = undefined
    this.thinking = undefined
    turn?.settle(hasVisibleResult)
  }

  /** Every block still waiting for a result (the run stopped): stop their clocks. */
  stopTools(): void {
    for (const block of this.allTools) block.stop()
  }

  toggleExpanded(): void {
    // An unanswered turn opens without changing the default. A click can also
    // close the last open turn, but it never closes standalone `!` output.
    const expanded = this.turnsExpanded
      ? this.turns.length === 0 ||
        this.allBash.length > 0 ||
        this.turns.some((turn) => turn.isExpanded)
      : this.turns.some((turn) => turn.isOpenWithoutResult)
    this.turnsExpanded = !expanded
    // A block that arrives later starts the way the log currently reads
    this.bashExpanded = this.turnsExpanded
    for (const turn of this.turns) turn.setExpanded(this.turnsExpanded)
    for (const block of this.allBash) block.setExpanded(this.turnsExpanded)
    this.container.invalidate()
    this.requestRender()
  }

  toggleThinking(): boolean {
    this.setHideThinking(!this.hideThinking)
    return this.hideThinking
  }

  setHideThinking(hidden: boolean): void {
    this.hideThinking = hidden
    for (const message of this.allAssistant) message.setHideThinking(hidden)
    this.requestRender()
  }

  private currentTurn(): TurnFold {
    if (this.turn) return this.turn
    const turn = new TurnFold(this.requestRender, this.turnsExpanded)
    this.turns.push(turn)
    this.container.addChild(turn)
    this.turn = turn
    return turn
  }

  /**
   * Answer text streams outside the fold: until a tool call shows it was only a preamble, the reader sees
   * the model's words as they arrive rather than a blank fold line.
   */
  private answerText(): AssistantMessage {
    if (!this.answer) {
      this.answer = new AssistantMessage(this.hideThinking)
      this.lastAnswer = this.answer
      this.allAssistant.push(this.answer)
      this.container.addChild(this.answer)
    }
    return this.answer
  }

  /** Thinking belongs to the process, so it streams inside the fold. */
  private thinkingText(): AssistantMessage {
    if (!this.thinking) {
      this.thinking = new AssistantMessage(this.hideThinking)
      this.allAssistant.push(this.thinking)
      this.currentTurn().add(this.thinking)
    }
    return this.thinking
  }

  /** The text before a tool call was a preamble: it joins the process instead of staying on screen. */
  private foldAnswer(): void {
    const answer = this.answer
    this.answer = undefined
    if (!answer) return
    if (this.lastAnswer === answer) this.lastAnswer = undefined
    this.container.removeChild(answer)
    if (answer.hasText) this.currentTurn().add(answer)
    else this.allAssistant.splice(this.allAssistant.indexOf(answer), 1)
  }

  // ---------------------------------------------------------------- Tools

  addTool(id: string, name: string, input: unknown): void {
    // The model stopped thinking to call a tool
    this.turn?.stopThinking()
    this.foldAnswer()
    const turn = this.currentTurn()
    const block = new ToolBlock(name, input, this.requestRender, this.images)
    this.tools.set(id, block)
    this.allTools.push(block)
    turn.add(block)
    turn.noteTool(name)
  }

  hasTool(id: string): boolean {
    return this.tools.has(id)
  }

  startTool(id: string): void {
    this.tools.get(id)?.start()
  }

  updateTool(id: string, partialResult: unknown): void {
    this.tools.get(id)?.update(partialResult)
  }

  settleTool(
    id: string,
    output: unknown,
    isError: boolean,
    details?: unknown,
    durationMs?: number,
  ): void {
    this.tools.get(id)?.setResult(output, isError, details, durationMs)
  }

  // ---------------------------------------------------------------- `!` commands

  /** `!` output never folds, so it keeps its preview and expands on its own. */
  addBash(
    command: string,
    excludeFromContext: boolean,
    container: Container = this.container,
  ): BashExecution {
    const block = new BashExecution(
      command,
      excludeFromContext,
      this.bashExpanded,
    )
    this.allBash.push(block)
    container.addChild(block)
    return block
  }
}
