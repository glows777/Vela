import { expect, test } from 'bun:test'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { ChatLog } from '../../../src/cli/tui/chat-log.ts'

test('a committed reply fills the partial stream exactly once, including adjacent text parts', () => {
  const log = new ChatLog(() => {})
  log.appendText('The fir', 0)
  log.recoverAssistant({
    role: 'assistant',
    content: [
      { type: 'text', text: 'The first ' },
      { type: 'text', text: 'and second parts.' },
    ],
  })
  log.nextMessage()
  log.endTurn()
  const screen = stripTerminalSequences(log.container.render(100).join('\n'))
  expect(screen.match(/The first and second parts\./g)).toHaveLength(1)
  expect(screen.match(/The fir/g)).toHaveLength(1)
})
