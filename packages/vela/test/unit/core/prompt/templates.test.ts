import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tempDir } from '../../../../../../test/support/vela.ts'
import {
  expandPromptTemplate,
  loadOwnerPromptTemplates,
  loadPromptTemplates,
  parseCommandArgs,
  substituteArgs,
} from '../../../../src/driver/prompt/templates.ts'

const dirs: { cleanup(): void }[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) dir.cleanup()
})

function setup(files: Record<string, string>): string {
  const dir = tempDir()
  dirs.push(dir)
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir.path, path)), { recursive: true })
    writeFileSync(join(dir.path, path), content)
  }
  return dir.path
}

test('parseCommandArgs splits on whitespace and keeps quoted groups', () => {
  expect(parseCommandArgs(`a "b c" 'd e'  f`)).toEqual(['a', 'b c', 'd e', 'f'])
  expect(parseCommandArgs('')).toEqual([])
})

test('substituteArgs supports positional, all, defaults and slices like pi', () => {
  const args = ['one', 'two', 'three']
  expect(substituteArgs('$1-$2-$4', args)).toBe('one-two-')
  expect(substituteArgs('$@ | $ARGUMENTS', args)).toBe(
    'one two three | one two three',
  )
  // biome-ignore lint/suspicious/noTemplateCurlyInString: ${...} is the prompt-template placeholder syntax under test
  expect(substituteArgs('${4:-none} ${1:-x}', args)).toBe('none one')
  // biome-ignore lint/suspicious/noTemplateCurlyInString: ${...} is the prompt-template placeholder syntax under test
  expect(substituteArgs('${@:-empty}', [])).toBe('empty')
  // biome-ignore lint/suspicious/noTemplateCurlyInString: ${...} is the prompt-template placeholder syntax under test
  expect(substituteArgs('${@:2}', args)).toBe('two three')
  // biome-ignore lint/suspicious/noTemplateCurlyInString: ${...} is the prompt-template placeholder syntax under test
  expect(substituteArgs('${@:2:1}', args)).toBe('two')
  // values are not substituted again
  expect(substituteArgs('$1', ['$2', 'x'])).toBe('$2')
})

test('templates load from directories and files; description from frontmatter or the first line; first name wins', () => {
  const root = setup({
    'project/review.md':
      '---\ndescription: Review a file\nargument-hint: <file>\n---\nReview $1 carefully',
    'project/notes.txt': 'not a template',
    'user/review.md': 'User review',
    'user/explain.md': `\n${'Explain this code in plain words please, step by step, with examples'}\n`,
  })
  const { templates, diagnostics } = loadPromptTemplates([
    join(root, 'project'),
    join(root, 'user'),
    join(root, 'missing'),
  ])
  expect(templates.map((t) => t.name)).toEqual(['review', 'explain'])
  expect(templates[0]).toMatchObject({
    description: 'Review a file',
    argumentHint: '<file>',
    content: 'Review $1 carefully',
  })
  expect(templates[1]!.description).toBe(
    'Explain this code in plain words please, step by step, with ...',
  )
  expect(diagnostics.map((d) => d.message)).toEqual([
    `prompt template name "review" is already used by ${join(root, 'project/review.md')}; skipped`,
  ])
})

test('owner selection accepts only files strictly inside the prompts root', () => {
  const root = setup({
    'prompts/yes.md': 'allowed',
    'prompts/folder.md/nested.md': 'nested',
    'prompts-private/no.md': 'private',
  })
  const prompts = join(root, 'prompts')
  symlinkSync('../prompts-private/no.md', join(prompts, 'sibling.md'))
  symlinkSync('.', join(prompts, 'root.md'))
  expect(loadOwnerPromptTemplates(prompts, [])).toEqual([])
  expect(
    loadOwnerPromptTemplates(prompts, ['sibling', 'root', 'folder', 'yes']).map(
      (t) => t.name,
    ),
  ).toEqual(['yes'])
})

test('expandPromptTemplate replaces /<name> args and leaves other text alone', () => {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: ${@:2} is prompt-template placeholder syntax in this fixture
  const root = setup({ 'p/fix.md': 'Fix $1 in ${@:2}' })
  const { templates } = loadPromptTemplates([join(root, 'p')])
  expect(expandPromptTemplate('/fix "the bug" a.ts b.ts', templates)).toBe(
    'Fix the bug in a.ts b.ts',
  )
  expect(expandPromptTemplate('/nope x', templates)).toBeUndefined()
  expect(expandPromptTemplate('fix x', templates)).toBeUndefined()
})
