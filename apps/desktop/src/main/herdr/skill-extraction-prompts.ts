/**
 * Bounded conversation summarizer and 2-phase Utility Model prompts (Judge +
 * Author) for Cross-5-Engine `afterturn` Skill Auto-Extraction.
 *
 * Adapted from `yetone/alma` MIT `server-go/internal/afterturn/{skillextract,skillprompts}.go`.
 * Strictly Electron-free.
 */

import type { Message } from '../../shared/bridge.ts'
import { normalizeStepSummaryToolName } from '../../shared/herdr-step-summary.ts'
import type { PersonalSkillSummary } from '../integrations/personal-skill-installer.ts'

const SKILL_SUMMARY_RECENT_MESSAGES = 8
const SKILL_SUMMARY_EARLIER_PART_MAX_CHARS = 300
const SKILL_SUMMARY_EARLIER_SECTION_MAX_CHARS = 3_000
const SKILL_SUMMARY_RECENT_PART_MAX_CHARS = 3_000
export const SKILL_SUMMARY_TOTAL_MAX_CHARS = 18_000
const MAX_EXISTING_SKILLS_IN_PROMPT = 50
const MAX_EXISTING_SKILLS_PROMPT_CHARS = 4_000
const MAX_EXISTING_SKILL_DESC_CHARS = 200
const MAX_EXISTING_SKILL_CONTENT_CHARS = 12_000
const MAX_FRICTION_HINTS = 3
const MAX_FRICTION_HINT_CHARS = 140

const SKILL_ANALYSIS_SYSTEM_PROMPT = `You are a skill extraction analyst. Your task is to analyze a completed AI conversation and determine if it contains a reusable workflow pattern worth extracting as a reusable "Skill".

## What is a Skill?

A Skill is a reusable instruction set that teaches an AI assistant how to perform a specific type of task. Skills are stored as markdown files and automatically loaded when relevant.

## When to Extract a Skill

**EXTRACT when the conversation demonstrates:**
- A multi-step workflow that could be reused (e.g., "deploy to staging", "set up a new React component with tests")
- Domain-specific procedures with non-obvious steps
- A tool usage pattern combining multiple tools in a specific way
- A process the user is likely to repeat in future conversations
- Specialized knowledge about a codebase, API, or system

**DO NOT extract when:**
- The conversation is a simple Q&A or chat
- The task is highly specific to a one-time situation (e.g., "fix this exact bug")
- The workflow is trivial (1-2 simple steps)
- An existing skill already covers this workflow adequately
- The conversation is mostly debugging/troubleshooting a specific issue
- The task is purely informational (explaining concepts, reading code)

## Guidelines

- Be VERY selective - most conversations should NOT produce a skill
- Only extract genuinely reusable patterns
- Prefer concise, focused skills over broad, vague ones
- The skill name must be lowercase kebab-case matching ^[a-z0-9][a-z0-9-]{1,62}$ (e.g., "deploy-staging", "setup-react-component")
- The description should be a single sentence explaining when to use the skill

## Existing Skills

The user message provides an "Existing Skills" list of skills that already exist. If the conversation's workflow overlaps with an existing skill, either skip extraction or suggest updating the existing one.

## Response Format

Respond with a JSON object:
{
  "worthy": true/false,
  "skillName": "kebab-case-name",
  "skillDescription": "One sentence describing when to use this skill",
  "reasoning": "Brief explanation of your decision",
  "existingSkillToUpdate": "existing-skill-name or null"
}

If not worthy, still provide skillName/skillDescription as empty strings.`

const SKILL_GENERATION_SYSTEM_PROMPT = `You are a skill author. Your task is to generate a complete, high-quality SKILL.md file based on the conversation below.

## SKILL.md Format

A skill file has YAML frontmatter followed by markdown instructions:

\`\`\`markdown
---
name: {skillName}
description: {skillDescription}
allowed-tools:
  - Bash
  - Read
  - Write
---

# Skill Title

Clear, actionable instructions for the AI assistant...
\`\`\`

## Guidelines for Writing Skills

1. **Be specific and actionable** - Write clear step-by-step instructions
2. **Include tool usage patterns** - Specify which tools to use and how
3. **Add examples** - Include command examples, code snippets, or templates where helpful
4. **Handle edge cases** - Mention common pitfalls and how to handle them
5. **Keep it focused** - One skill = one workflow. Don't try to cover everything
6. **Use imperative mood** - "Run the tests", "Check the output", not "You should run the tests"
7. **allowed-tools** - Only list tools that the skill genuinely needs (Bash, Read, Write, Edit, Glob, Grep, etc.)

## What to Extract From the Conversation

- The core workflow steps that were performed
- Key commands, code patterns, or configurations used
- Decision points and how to handle them
- Error handling patterns observed
- Any domain-specific knowledge demonstrated

## What NOT to Include

- Conversation-specific details (file paths, variable names specific to this task)
- Debugging detours or mistakes made during the conversation
- User-specific preferences (unless they're part of the workflow)
- Redundant explanations

Generate ONLY the complete SKILL.md content (including the --- frontmatter delimiters). No other text.`

/** Truncates a UTF-16 string safely without splitting a surrogate pair. */
function truncateSafe(text: string, maxChars: number, suffix: string): string {
  if (text.length <= maxChars) return text
  const keep = Math.max(0, maxChars - suffix.length)
  if (keep === 0) return suffix.slice(0, maxChars)
  let end = keep
  const lastCode = text.charCodeAt(end - 1)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end = Math.max(0, end - 1)
  }
  return `${text.slice(0, end)}${suffix}`
}

/** Counts settled (non-running, non-pending) tool invocations across a transcript. */
export function countSettledToolCalls(messages: readonly Message[]): number {
  let total = 0
  for (const msg of messages) {
    if (!msg.tools || msg.tools.length === 0) continue
    for (const tool of msg.tools) {
      if (tool.status === 'pending' || tool.status === 'running') continue
      total++
    }
  }
  return total
}

function collectMessageSummaryParts(
  msg: Message,
): Array<
  | { kind: 'text'; role: 'User' | 'Assistant'; text: string }
  | { kind: 'tool'; name: string }
> {
  if (msg.role !== 'user' && msg.role !== 'assistant') return []
  const role: 'User' | 'Assistant' = msg.role === 'user' ? 'User' : 'Assistant'
  const out: Array<
    | { kind: 'text'; role: 'User' | 'Assistant'; text: string }
    | { kind: 'tool'; name: string }
  > = []

  if (msg.tools && msg.tools.length > 0) {
    for (const tool of msg.tools) {
      if (tool.status === 'pending' || tool.status === 'running') continue
      const name = normalizeStepSummaryToolName(tool.name)
      if (name) out.push({ kind: 'tool', name })
    }
  }

  const text = msg.text.trim()
  if (text) {
    out.push({ kind: 'text', role, text })
  }
  return out
}

/**
 * Builds a bounded conversation summary (`<= 18,000` chars):
 * - Earlier messages: `300` chars/part, section capped at `3,000` chars
 * - Last `8` messages: `3,000` chars/part
 * - Tool calls collapsed to `[Tool: name]`
 */
export function buildSkillConversationSummary(
  messages: readonly Message[],
): string {
  const relevant = messages.filter(
    (m) => m.role === 'user' || m.role === 'assistant',
  )
  if (relevant.length === 0) return ''

  const splitAt = Math.max(0, relevant.length - SKILL_SUMMARY_RECENT_MESSAGES)
  const earlier = relevant.slice(0, splitAt)
  const recent = relevant.slice(splitAt)
  const sections: string[] = []

  if (earlier.length > 0) {
    const lines: string[] = []
    for (const msg of earlier) {
      for (const part of collectMessageSummaryParts(msg)) {
        if (part.kind === 'tool') {
          lines.push(`[Tool: ${part.name}]`)
        } else {
          const clipped = truncateSafe(
            part.text,
            SKILL_SUMMARY_EARLIER_PART_MAX_CHARS,
            '...',
          )
          lines.push(`${part.role}: ${clipped}`)
        }
      }
    }
    if (lines.length > 0) {
      const capped = truncateSafe(
        lines.join('\n'),
        SKILL_SUMMARY_EARLIER_SECTION_MAX_CHARS,
        '\n...',
      )
      sections.push(
        `## Earlier Context (${earlier.length} messages, condensed)\n\n${capped}`,
      )
    }
  }

  if (recent.length > 0) {
    const lines: string[] = []
    for (const msg of recent) {
      for (const part of collectMessageSummaryParts(msg)) {
        if (part.kind === 'tool') {
          lines.push(`[Tool: ${part.name}]`)
        } else {
          const clipped = truncateSafe(
            part.text,
            SKILL_SUMMARY_RECENT_PART_MAX_CHARS,
            '...',
          )
          lines.push(`**${part.role}:** ${clipped}`)
        }
      }
    }
    if (lines.length > 0) {
      sections.push(
        `## Recent Conversation (${recent.length} messages)\n\n${lines.join('\n\n')}`,
      )
    }
  }

  if (sections.length === 0) return ''
  return truncateSafe(
    sections.join('\n\n---\n\n'),
    SKILL_SUMMARY_TOTAL_MAX_CHARS,
    '\n\n...(truncated)',
  )
}

function formatFrictionHintsSection(frictionHints?: readonly string[]): string {
  if (!frictionHints || frictionHints.length === 0) return ''
  const lines: string[] = []
  for (const raw of frictionHints) {
    if (lines.length >= MAX_FRICTION_HINTS) break
    const clean = truncateSafe(
      raw
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
      MAX_FRICTION_HINT_CHARS,
      '...',
    )
    if (clean) lines.push(`- ${clean}`)
  }
  if (lines.length === 0) return ''
  return `\n\n## Rework / Friction Signals\n\n${lines.join('\n')}`
}

export function buildSkillAnalysisPrompt(input: {
  summary: string
  toolCallCount: number
  existingSkills: readonly PersonalSkillSummary[]
  frictionHints?: readonly string[]
}): { system: string; prompt: string } {
  let existingList = '(none)'
  if (input.existingSkills.length > 0) {
    const lines: string[] = []
    let chars = 0
    const limit = Math.min(
      input.existingSkills.length,
      MAX_EXISTING_SKILLS_IN_PROMPT,
    )
    for (let i = 0; i < limit; i++) {
      const skill = input.existingSkills[i]!
      const cleanDesc = truncateSafe(
        skill.description.replace(/\s+/g, ' ').trim(),
        MAX_EXISTING_SKILL_DESC_CHARS,
        '...',
      )
      const line = `- ${skill.name}: ${cleanDesc}`
      if (chars + line.length + 1 > MAX_EXISTING_SKILLS_PROMPT_CHARS) break
      lines.push(line)
      chars += line.length + 1
    }
    if (input.existingSkills.length > lines.length) {
      lines.push(`...(+${input.existingSkills.length - lines.length} more)`)
    }
    if (lines.length > 0) {
      existingList = lines.join('\n')
    }
  }
  const frictionSection = formatFrictionHintsSection(input.frictionHints)
  const prompt = `The following conversation involved ${input.toolCallCount} tool calls. Analyze whether it contains a reusable workflow worth extracting as a skill.\n\n## Existing Skills\n\n${existingList}${frictionSection}\n\n## Conversation:\n\n${input.summary}\n\nRespond with JSON only.`
  return { system: SKILL_ANALYSIS_SYSTEM_PROMPT, prompt }
}

export function buildSkillGenerationPrompt(input: {
  summary: string
  skillName: string
  skillDescription: string
  existingSkillToUpdate?: string | null
  existingContent?: string | null
  frictionHints?: readonly string[]
}): { system: string; prompt: string } {
  const cleanDesc = input.skillDescription.replace(/\s+/g, ' ').trim()
  const frictionSection = formatFrictionHintsSection(input.frictionHints)
  if (input.existingContent && input.existingSkillToUpdate) {
    const boundedExisting = truncateSafe(
      input.existingContent,
      MAX_EXISTING_SKILL_CONTENT_CHARS,
      '\n\n...(truncated)',
    )
    return {
      system: SKILL_GENERATION_SYSTEM_PROMPT,
      prompt: `Based on this conversation, UPDATE the existing skill "${input.existingSkillToUpdate}".\n\n## Existing Skill Content:\n${boundedExisting}\n\n## New Conversation (contains improvements/additions):\n${input.summary}${frictionSection}\n\n## Skill Details:\n- Name: ${input.skillName}\n- Description: ${cleanDesc}\n\nGenerate the complete updated SKILL.md content. Merge the new knowledge with the existing skill, keeping what's still valid and adding what's new.`,
    }
  }
  return {
    system: SKILL_GENERATION_SYSTEM_PROMPT,
    prompt: `Based on this conversation, create a new skill.\n\n## Conversation:\n${input.summary}${frictionSection}\n\n## Skill Details:\n- Name: ${input.skillName}\n- Description: ${cleanDesc}\n\nGenerate the complete SKILL.md content.`,
  }
}
