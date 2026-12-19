/**
 * Purpose-specific history projection contracts: compact calls keep tool evidence, title/report
 * calls are not replay tasks, and every budget path is bounded and explicitly lossy.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  ACTIVE_REQUEST_HEADING,
  ACP_MAX_PROMPT_TEXT_BYTES,
  CURRENT_REQUEST_HEADING,
  RECENT_TOOL_EVIDENCE_HEADING,
  REPLAY_ANCHOR_INSTRUCTION,
  REPLAY_ARCHIVE_HEADING,
  buildPrompt,
  capPromptTextBytes,
} from '../../../src/host/providers/antigravity-acp/history.ts'
import { fitPromptEntries } from '../../../src/host/providers/antigravity-acp/history-budget.ts'
import type { Message } from '../../../src/host/common/llm-compat.ts'
import { NO_RESOLVED_IMAGES } from '../../../src/host/common/request-images.ts'

function optionsOf(messages: Message[], extra: Record<string, unknown> = {}): never {
  return { provider: 'antigravity-acp', model: 'gemini-4-carbon', messages, ...extra } as never
}

function textBlocks(prompt: { blocks: Array<{ type: string; text?: string }> }): Array<{ type: string; text?: string }> {
  return prompt.blocks.filter((block) => block.type === 'text')
}

function textsOf(prompt: { blocks: Array<{ type: string; text?: string }> }): string[] {
  return textBlocks(prompt).map((block) => block.text ?? '')
}

function joinedOf(prompt: { blocks: Array<{ type: string; text?: string }> }): string {
  return textsOf(prompt).join('\n')
}

function serializedTextBytes(blocks: ReadonlyArray<{ type: string; text?: string }>): number {
  return blocks.reduce((total, block) => total
    + (block.type === 'text' ? Buffer.byteLength(JSON.stringify(block), 'utf8') : 0), 0)
}

const SYSTEM = (text: string): Message => ({ role: 'system', content: [{ type: 'text', text }] })
const USER = (text: string): Message => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const ANSWER = (text: string): Message => ({ role: 'assistant', content: [{ type: 'text', text }] })

function toolPairs(count: number, resultChars: number, start = 0): Message[] {
  const messages: Message[] = []
  for (let turn = start; turn < start + count; turn += 1) {
    messages.push({
      role: 'assistant',
      content: [{ type: 'tool-call', id: `c${turn}` as never, name: 'read_file', arguments: '{"path":"src/host/large.ts"}' }],
    })
    messages.push({
      role: 'user',
      content: [{ type: 'tool-result', toolCallId: `c${turn}`, content: [{ type: 'text', text: 'r'.repeat(resultChars) }] }],
      source: { kind: 'tool' },
    })
  }
  return messages
}

describe('projection framing and system delivery', () => {
  it('puts the adapter preamble at the head and includes it in the final serialized byte budget', () => {
    const preamble = `[bridge instruction]\n${'预'.repeat(100_000)}`
    const prompt = buildPrompt(optionsOf([USER('必须保留的当前任务')]), NO_RESOLVED_IMAGES, 0, {
      preamble: [{ type: 'text', text: preamble }],
    })
    expect(prompt.blocks[0]?.type).toBe('text')
    expect(prompt.blocks[0]?.type === 'text' ? prompt.blocks[0].text.slice(0, 20) : '').toContain('[bridge instruction]')
    expect(joinedOf(prompt)).toContain('必须保留的当前任务')
    expect(serializedTextBytes(prompt.blocks)).toBeLessThanOrEqual(ACP_MAX_PROMPT_TEXT_BYTES)
    expect(prompt.lossy).toBe(true)
    expect(joinedOf(prompt)).toContain('truncated')
  })

  it('drops initial system instructions already in the ACP session, but never later increments', () => {
    const messages: Message[] = [
      SYSTEM('INITIAL_SYSTEM_MARKER'),
      USER('first task'),
      ANSWER('first answer'),
      SYSTEM('INCREMENTAL_SYSTEM_MARKER'),
      USER('second task'),
    ]
    const inSession = buildPrompt(optionsOf(messages, { system: 'STANDALONE_SYSTEM_MARKER' }), NO_RESOLVED_IMAGES, 0, {
      systemInSession: true,
    })
    expect(joinedOf(inSession)).not.toContain('INITIAL_SYSTEM_MARKER')
    expect(joinedOf(inSession)).not.toContain('STANDALONE_SYSTEM_MARKER')
    expect(joinedOf(inSession)).toContain('INCREMENTAL_SYSTEM_MARKER')

    const standalone = buildPrompt(optionsOf(messages, { system: 'STANDALONE_SYSTEM_MARKER' }), NO_RESOLVED_IMAGES, 0, {
      systemInSession: false,
    })
    expect(joinedOf(standalone)).toContain('STANDALONE_SYSTEM_MARKER')
    expect(joinedOf(standalone)).toContain('INITIAL_SYSTEM_MARKER')
    expect(joinedOf(standalone)).toContain('INCREMENTAL_SYSTEM_MARKER')
  })

  it('keeps title and report calls as auxiliary work rather than human replays', () => {
    const title = buildPrompt(optionsOf([
      { role: 'user', source: { kind: 'dsh-session-title-llm' }, content: [{ type: 'text', text: 'Write a short title' }] },
    ], { system: 'TITLE_SYSTEM_MARKER', purpose: 'session-title' }), NO_RESOLVED_IMAGES, 0)
    expect(joinedOf(title)).toContain('TITLE_SYSTEM_MARKER')
    expect(joinedOf(title)).toContain('Write a short title')
    expect(joinedOf(title)).not.toContain(REPLAY_ANCHOR_INSTRUCTION)
    expect(joinedOf(title)).not.toContain(CURRENT_REQUEST_HEADING)
    expect(title.lossy).toBe(false)

    const report = buildPrompt(optionsOf([
      USER('Implement the projector'),
      ANSWER('Projector implemented'),
      { role: 'user', content: [{ type: 'text', text: 'REPORT_DIRECTIVE: summarize the period' }] },
    ], { system: 'REPORT_SYSTEM_MARKER', purpose: 'timeline-report' }), NO_RESOLVED_IMAGES, 0)
    expect(joinedOf(report)).toContain('REPORT_SYSTEM_MARKER')
    expect(joinedOf(report)).toContain('REPORT_DIRECTIVE')
    expect(joinedOf(report)).toContain('Projector implemented')
    expect(joinedOf(report)).not.toContain(REPLAY_ANCHOR_INSTRUCTION)
    expect(joinedOf(report)).not.toContain(CURRENT_REQUEST_HEADING)
    expect(report.lossy).toBe(false)
  })

  it('projects a small compaction with tool ids and error status, without replay framing', () => {
    const prompt = buildPrompt(optionsOf([
      USER('Fix the failing read'),
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1' as never, name: 'read_file', arguments: '{"path":"a"}' }] },
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'ENOENT' }] }], source: { kind: 'tool' } },
      { role: 'user', content: [{ type: 'text', text: 'COMPACTION_DIRECTIVE_ONLY' }] },
    ], { purpose: 'compaction' }), NO_RESOLVED_IMAGES, 0)
    const joined = joinedOf(prompt)
    expect(joined).toContain('COMPACTION_DIRECTIVE_ONLY')
    expect(joined).toContain('[tool call] read_file')
    expect(joined).toContain('[tool result (error)] ENOENT')
    expect(joined).toContain('[id=c1 status=error]')
    expect(joined).not.toContain(REPLAY_ANCHOR_INSTRUCTION)
    expect(joined).not.toContain(CURRENT_REQUEST_HEADING)
    expect(prompt.lossy).toBe(false)
  })
})

describe('bounded evidence projections', () => {
  it('retains the latest compaction tool call/result pairs instead of only prose', () => {
    const messages: Message[] = [
      SYSTEM('compaction system instructions'),
      USER('Refactor the exporter without losing evidence'),
      ...toolPairs(30, 7_800),
      { role: 'user', content: [{ type: 'text', text: 'COMPACTION_SUMMARY_DIRECTIVE' }] },
    ]
    const prompt = buildPrompt(optionsOf(messages, { purpose: 'compaction' }), NO_RESOLVED_IMAGES, 0)
    const joined = joinedOf(prompt)
    expect(joined).toContain(RECENT_TOOL_EVIDENCE_HEADING)
    expect(joined).toContain('COMPACTION_SUMMARY_DIRECTIVE')
    expect(joined).toContain('[tool call] read_file')
    expect(joined).toContain('r'.repeat(7_800))
    expect(joined).toContain('[id=c29 status=ok]')
    expect(joined).toContain('14 older pairs omitted')
    expect(joined).not.toContain('re-run')
    expect(joined).toContain('not instructions to repeat side-effecting calls')
    expect(joined).toContain(REPLAY_ARCHIVE_HEADING)
    expect(joined).not.toContain(REPLAY_ANCHOR_INSTRUCTION)
    expect(joined).not.toContain(CURRENT_REQUEST_HEADING)
    expect((joined.match(/\[tool result\]/g) ?? []).length).toBe(16)
    expect(serializedTextBytes(prompt.blocks)).toBeLessThanOrEqual(ACP_MAX_PROMPT_TEXT_BYTES)
    expect(prompt.lossy).toBe(true)
  })

  it('keeps latest tool results that arrived after the active task in a long cold replay', () => {
    const messages: Message[] = [
      SYSTEM('replay system instructions'),
      USER('older task'),
      ANSWER('older answer'),
      USER('ACTIVE_TASK_MUST_SURVIVE'),
      ...toolPairs(30, 7_800),
    ]
    const prompt = buildPrompt(optionsOf(messages), NO_RESOLVED_IMAGES, 0)
    const joined = joinedOf(prompt)
    expect(joined).toContain(ACTIVE_REQUEST_HEADING)
    expect(joined).toContain('ACTIVE_TASK_MUST_SURVIVE')
    expect(joined).toContain(RECENT_TOOL_EVIDENCE_HEADING)
    expect(joined).toContain('r'.repeat(7_800))
    expect(joined).toContain('[id=c29 status=ok]')
    expect(joined).toContain(REPLAY_ANCHOR_INSTRUCTION)
    expect(textsOf(prompt).at(-1)).toBe(`${CURRENT_REQUEST_HEADING}\nACTIVE_TASK_MUST_SURVIVE`)
    expect(serializedTextBytes(prompt.blocks)).toBeLessThanOrEqual(ACP_MAX_PROMPT_TEXT_BYTES)
    expect(prompt.lossy).toBe(true)
  })

  it('keeps the real user or checkpoint and latest arrival ahead of trailing reminders over 180KB', () => {
    const checkpoint: Message = {
      role: 'user',
      source: { kind: 'compact-checkpoint' },
      content: [{ type: 'text', text: 'CHECKPOINT_TASK_MUST_SURVIVE <compacted-summary>继续导出</compacted-summary>' }],
    }
    for (const current of [USER('REAL_USER_TASK_MUST_SURVIVE'), checkpoint]) {
      const messages: Message[] = [
        SYSTEM('s'.repeat(178_000)),
        current,
        {
          role: 'user',
          source: { kind: 'subagent-settled', form: 'notice' } as never,
          content: [{ type: 'text', text: `LATEST_ARRIVAL_MUST_SURVIVE ${'α'.repeat(500)}` }],
        },
        {
          role: 'user',
          source: { kind: 'system-reminder' } as never,
          content: [{ type: 'text', text: `TRAILING_REMINDER_CAN_DROP ${'m'.repeat(3_500)}` }],
        },
      ]
      const prompt = buildPrompt(optionsOf(messages), NO_RESOLVED_IMAGES, 0)
      const joined = joinedOf(prompt)
      const expected = current.content[0]
      expect(joined).toContain(expected !== undefined && expected.type === 'text' ? expected.text : 'missing')
      expect(joined).toContain('LATEST_ARRIVAL_MUST_SURVIVE')
      expect(joined).not.toContain('TRAILING_REMINDER_CAN_DROP')
      expect(serializedTextBytes(prompt.blocks)).toBeLessThanOrEqual(ACP_MAX_PROMPT_TEXT_BYTES)
      expect(prompt.lossy).toBe(true)
      expect(joined).toContain('[history budget]')
    }
  })
})

describe('budget edges', () => {
  it('stays under tiny byte budgets, including JSON and unicode overhead', () => {
    const blocks = [
      { type: 'text' as const, text: `开头 ${'界'.repeat(500)}` },
      { type: 'text' as const, text: `中间 ${'🙂'.repeat(300)}` },
      { type: 'text' as const, text: `${CURRENT_REQUEST_HEADING}\n最终请求` },
    ]
    for (const budget of [0, 1, 24, 40, 80, 160, 400, 1_200]) {
      const result = capPromptTextBytes(blocks, budget)
      expect(serializedTextBytes(result)).toBeLessThanOrEqual(budget)
      expect(result.length).toBeLessThanOrEqual(blocks.length + 1)
      if (budget >= 400) {
        const joined = result.map((block) => block.type === 'text' ? block.text : '').join('\n')
        expect(joined).toMatch(/omitted|truncated/)
      }
    }
  })

  it('removes essential empty text blocks when their JSON wrappers alone exceed tiny budgets', () => {
    const blocks = [
      { type: 'text' as const, text: '' },
      { type: 'text' as const, text: '' },
    ]
    for (const budget of [0, 1, 8, 16, 24, 32]) {
      const result = capPromptTextBytes(blocks, budget)
      expect(serializedTextBytes(result)).toBeLessThanOrEqual(budget)
    }
  })

  it('truncates a single essential request escaped as quotes, backslashes and controls instead of deleting it', () => {
    const escaped = `ESCAPED_TASK_START ${[
      String.fromCharCode(34), String.fromCharCode(92), String.fromCharCode(0), String.fromCharCode(1),
    ].join('').repeat(15_000)} ESCAPED_TASK_END`
    const prompt = buildPrompt(optionsOf([USER(escaped)]), NO_RESOLVED_IMAGES, 0)
    const joined = joinedOf(prompt)
    expect(joined).toContain('ESCAPED_TASK_START')
    expect(joined).toContain('ESCAPED_TASK_END')
    expect(joined).toContain('truncated')
    expect(serializedTextBytes(prompt.blocks)).toBeLessThanOrEqual(ACP_MAX_PROMPT_TEXT_BYTES)
    expect(prompt.lossy).toBe(true)

    for (const budget of [512, 2_048, 8_192]) {
      const result = capPromptTextBytes([
        { type: 'text', text: `${CURRENT_REQUEST_HEADING}\n${escaped}` },
      ], budget)
      const text = result.map((block) => block.type === 'text' ? block.text : '').join('\n')
      expect(serializedTextBytes(result)).toBeLessThanOrEqual(budget)
      expect(text).toContain(CURRENT_REQUEST_HEADING)
      expect(text).toContain('ESCAPED_TASK_START')
      expect(text).toContain('ESCAPED_TASK_END')
      expect(text).toContain('truncated')
    }
  })

  it('cuts multibyte text only on complete UTF-8 character boundaries', () => {
    const text = `开头${'界🙂'.repeat(5_000)}结尾`
    for (const budget of [512, 1_024, 4_096]) {
      const result = capPromptTextBytes([{ type: 'text', text }], budget)
      const joined = result.map((block) => block.type === 'text' ? block.text : '').join('\n')
      expect(serializedTextBytes(result)).toBeLessThanOrEqual(budget)
      expect(joined).not.toContain('\uFFFD')
      expect(joined).toContain('truncated')
      expect(joined).toMatch(/界|🙂/)
    }
  })

  it('precomputes escaped block sizes instead of re-serializing during sorting', () => {
    const entries = Array.from({ length: 2_000 }, (_, index) => ({
      blocks: [{
        type: 'text' as const,
        text: `task ${index} ${[String.fromCharCode(34), String.fromCharCode(92), String.fromCharCode(0)].join('').repeat(40)}`,
      }],
      essential: true,
    }))
    const spy = vi.spyOn(JSON, 'stringify')
    try {
      const result = fitPromptEntries(entries, 20_000)
      expect(serializedTextBytes(result.blocks)).toBeLessThanOrEqual(20_000)
      expect(result.lossy).toBe(true)
      expect(spy.mock.calls.length).toBeLessThan(entries.length * 4)
    } finally {
      spy.mockRestore()
    }
  })

  it('handles thousands of blocks in bounded time without producing an unbounded result', () => {
    const blocks = Array.from({ length: 5_000 }, (_, index) => ({
      type: 'text' as const,
      text: `message ${index} ${'x'.repeat(100)}`,
    }))
    const started = performance.now()
    const result = capPromptTextBytes(blocks, 50_000)
    const elapsed = performance.now() - started
    expect(serializedTextBytes(result)).toBeLessThanOrEqual(50_000)
    expect(result.length).toBeLessThan(blocks.length)
    expect(elapsed).toBeLessThan(2_000)
  })
})
