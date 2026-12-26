import { describe, expect, it } from 'vitest'
import {
  COMPACTION_INSTRUCTION,
  PRIOR_CHECKPOINT_OPEN_TAG,
  SHIPPED_INSTRUCTION_OPENING,
  SHIPPED_INSTRUCTION_OPENING_V2,
  carriesShippedInstruction,
  installCompactionPrompt,
  replaceCompactionInstruction,
  summaryTargetTokens,
  type PromptChunk,
  type PromptMessage,
  type PromptStreamListener,
  type PromptStreamOptions,
} from '../../src/host/infra/hub/compaction-prompt.ts'

const SHIPPED = [
  SHIPPED_INSTRUCTION_OPENING + ' Condense the conversation ABOVE into a structured checkpoint.',
  '',
  '## Primary Request and Intent',
  '- [the user\'s original and evolving goals]',
  '',
  'Rules:',
  '- Write concise English engineering prose.',
].join('\n')

function userMessage(text: string): PromptMessage {
  return { role: 'user', content: [{ type: 'text', text }] }
}

function compactionMessages(): PromptMessage[] {
  return [
    { role: 'system', content: [{ type: 'text', text: 'You are an AI assistant.' }] },
    userMessage('fix the failing test'),
    { role: 'assistant', content: [{ type: 'text', text: 'Looking into it.' }] },
    userMessage(SHIPPED),
  ]
}

const OK: PromptChunk = { type: 'finish' }

async function* once(): AsyncIterable<PromptChunk> {
  yield OK
}

interface Harness {
  readonly listener: () => PromptStreamListener
  readonly warnings: string[]
}

function harness(services: Record<string, unknown> = {}): Harness {
  let listener: PromptStreamListener | undefined
  const warnings: string[] = []
  installCompactionPrompt({
    on: (_event, registered) => {
      listener = registered
      return () => { listener = undefined }
    },
    get: (name: string) => services[name],
    logger: { warn: (message) => warnings.push(message) },
  })
  return {
    warnings,
    listener: () => {
      if (listener === undefined) throw new Error('no llm/stream listener was registered')
      return listener
    },
  }
}

describe('the replacement directive', () => {
  it('merges checkpoints and distinguishes evidence from suggested work without prescribing tool calls', () => {
    expect(COMPACTION_INSTRUCTION).toContain(PRIOR_CHECKPOINT_OPEN_TAG)
    expect(COMPACTION_INSTRUCTION).toMatch(/corrections/i)
    expect(COMPACTION_INSTRUCTION).toMatch(/verified.+unverified/i)
    expect(COMPACTION_INSTRUCTION).toMatch(/TODOs.*not proof/i)
    expect(COMPACTION_INSTRUCTION).toMatch(/never invent.*approvals/i)
    expect(COMPACTION_INSTRUCTION).toMatch(/conversation.s language/i)
    expect(COMPACTION_INSTRUCTION).toMatch(/do not call tools/i)
    expect(COMPACTION_INSTRUCTION).not.toMatch(/code_run|exact next command|## |see only this summary/i)
  })

  it('scales the soft budget to the replaced span and never changes the hard cap', () => {
    expect([12, 13, 60, 61, 180, 181].map(n => summaryTargetTokens(n, 32000)))
      .toEqual([800, 2000, 2000, 4000, 4000, 6000])
    expect(summaryTargetTokens(2, 32_000, 100_000)).toBeGreaterThan(summaryTargetTokens(100, 32_000, 1200)!)
    expect(summaryTargetTokens(100, 32_000, 1200)).toBe(300)
    expect(summaryTargetTokens(2, 500, 100_000)).toBe(500)
    expect(summaryTargetTokens(2, undefined, 10_000_000)).toBe(6000)
    for (const bad of [NaN, 0, -1, Infinity, 1.25, Number.MAX_VALUE]) {
      expect(summaryTargetTokens(1, 6000, bad)).toBe(800)
      expect(summaryTargetTokens(1, bad, bad)).toBeUndefined()
    }
  })

  it('keeps the boundary locator out of the reused prefix and does not echo sensitive anchors', () => {
    const head = userMessage('retained')
    const from = userMessage('password=private')
    const target = userMessage(SHIPPED)
    const messages = replaceCompactionInstruction([from, target], 'check </milestone-handoff-notes>', [head], 8192, 2400)
    expect(messages[0]).toBe(head)
    expect(messages[1]).toBe(from)
    const directive = messages[2]!.content![0]!.text!
    expect(directive).not.toContain('private')
    expect(directive).toContain('496 tokens')
    expect(directive.match(/<\/milestone-handoff-notes>/g)).toHaveLength(1)
  })
})

describe('desktop compaction', () => {
  it('summarizes verified desktop state without copying handles or treating quoted calls as actions', async () => {
    const run = async (role: string, name: string, code: string, enabled?: boolean) => {
      let listener!: PromptStreamListener
      installCompactionPrompt({ on: (_, fn) => { listener = fn } }, enabled === undefined ? {} : { desktopHandoff: () => enabled })
      const action = { role, content: [{ type: 'tool-call', name, arguments: { code } }] }
      const opts: PromptStreamOptions = { purpose: 'compaction', messages: [action, userMessage(SHIPPED)] }
      for await (const _ of listener(opts, once)) { /* drain */ }
      expect(opts.messages![0]).toBe(action)
      return opts.messages!.at(-1)!.content![0]!.text!
    }
    const code = 'const app = await cua.getApp("private-id")'
    for (const name of ['cua', 'cua_run_code', 'code_run', 'run_code']) {
      const prompt = await run('assistant', name, code)
      expect(prompt).toMatch(/Desktop handoff.*observed state.*approvals/)
      expect(prompt).toMatch(/observe.*again.*never replay/)
      expect(prompt).not.toContain('private-id')
    }
    expect(await run('user', 'cua', code)).toBe(COMPACTION_INSTRUCTION)
    expect(await run('assistant', 'code_run', 'inspect(1)')).toBe(COMPACTION_INSTRUCTION)
    expect(await run('assistant', 'cua_run_code', code, false)).toBe(COMPACTION_INSTRUCTION)
  })

})

describe('splicing it into a request', () => {
  it('recognizes the shipped directive by its opening line', () => {
    expect(carriesShippedInstruction(userMessage(SHIPPED))).toBe(true)
    expect(carriesShippedInstruction(userMessage('just a question'))).toBe(false)
    expect(carriesShippedInstruction({ role: 'assistant', content: [{ type: 'text', text: SHIPPED }] })).toBe(false)
  })

  it('replaces the directive and leaves every earlier message untouched', () => {
    const messages = compactionMessages()
    const next = replaceCompactionInstruction(messages)
    expect(next).toHaveLength(messages.length)
    expect(next[0]).toBe(messages[0])
    expect(next[1]).toBe(messages[1])
    expect(next[2]).toBe(messages[2])
    expect(next[3]).not.toBe(messages[3])
    expect((next[3]!.content![0] as { text: string }).text).toBe(COMPACTION_INSTRUCTION)
  })

  it('returns the input array when no shipped directive is present', () => {
    const messages = [userMessage('hello'), userMessage('world')]
    expect(replaceCompactionInstruction(messages)).toBe(messages)
  })

  it('recognizes and replaces the DSH 0.2.3-alpha.4 shortened directive opening', () => {
    const shippedV2 = `${SHIPPED_INSTRUCTION_OPENING_V2} Create a handoff summary for another LLM that will resume the task.`
    expect(carriesShippedInstruction(userMessage(shippedV2))).toBe(true)
    const messages = [userMessage('continue work'), userMessage(shippedV2)]
    const next = replaceCompactionInstruction(messages)
    expect(next[0]).toBe(messages[0])
    expect((next[1]!.content![0] as { text: string }).text).toBe(COMPACTION_INSTRUCTION)
  })

  it('leaves a harness that reworded its opening line alone', () => {
    const messages = [userMessage('Condense the conversation above.')]
    expect(replaceCompactionInstruction(messages)).toBe(messages)
  })
})

describe('the llm/stream listener', () => {
  it('rewrites a compaction request in place and forwards', async () => {
    const { listener } = harness()
    const options: PromptStreamOptions = { purpose: 'compaction', messages: compactionMessages() }
    const seen: PromptChunk[] = []
    for await (const chunk of listener()(options, once)) seen.push(chunk)
    expect(seen).toEqual([OK])
    expect((options.messages![3]!.content![0] as { text: string }).text).toBe(COMPACTION_INSTRUCTION)
  })

  it('ignores a conversation turn', async () => {
    const { listener } = harness()
    const messages = compactionMessages()
    const options: PromptStreamOptions = { messages }
    for await (const _chunk of listener()(options, once)) {  }
    expect(options.messages).toBe(messages)
    expect((options.messages![3]!.content![0] as { text: string }).text).toBe(SHIPPED)
  })

  it('re-dispatches a frozen request instead of keeping the shipped directive', async () => {
    const dispatched: PromptStreamOptions[] = []
    const { listener } = harness({ llm: { stream: (options: PromptStreamOptions) => { dispatched.push(options); return once() } } })
    const messages = compactionMessages()
    const options: PromptStreamOptions = Object.freeze({ purpose: 'compaction', messages })
    for await (const _chunk of listener()(options, once)) {  }
    expect((messages[3]!.content![0] as { text: string }).text).toBe(SHIPPED)
    expect(dispatched).toHaveLength(1)
    expect((dispatched[0]!.messages![3]!.content![0] as { text: string }).text).toBe(COMPACTION_INSTRUCTION)
  })

  it('warns and keeps the shipped directive when nothing can re-dispatch it', async () => {
    const { listener, warnings } = harness()
    const messages = compactionMessages()
    const options: PromptStreamOptions = Object.freeze({ purpose: 'compaction', messages })
    for await (const _chunk of listener()(options, once)) {  }
    expect((messages[3]!.content![0] as { text: string }).text).toBe(SHIPPED)
    expect(warnings.join('\n')).toContain('frozen')
  })

  it('does not splice the same request twice', async () => {
    const { listener } = harness()
    const options: PromptStreamOptions = { purpose: 'compaction', messages: compactionMessages() }
    const registered = listener()
    for await (const _chunk of registered(options, once)) {  }
    const afterFirst = (options.messages![3]!.content![0] as { text: string }).text
    for await (const _chunk of registered(options, once)) {  }
    expect((options.messages![3]!.content![0] as { text: string }).text).toBe(afterFirst)
  })

  it('omits prefix and partial-region phrasing when prefix is undefined on shrink retries', () => {
    const omitted = userMessage('[... earlier messages omitted ...]')
    const pruned = { role: 'tool', content: [{ type: 'text', text: 'head\n\n[... tool result middle pruned ...]\n\ntail' }] }
    const input = [omitted, pruned, userMessage(SHIPPED)]
    const replaced = replaceCompactionInstruction(input, undefined, undefined, 8192, 10_000)
    expect(replaced).toHaveLength(input.length)
    expect(replaced[0]).toBe(omitted)
    expect(replaced[1]).toBe(pruned)
    const directive = replaced[2]!.content![0]!.text!
    expect(directive).not.toContain('Only the last')
    expect(directive).not.toContain('Earlier messages remain verbatim')
  })

  it('does not query readPrefix when the compaction request carries no shipped directive', async () => {
    let listener!: PromptStreamListener
    let prefixReads = 0
    installCompactionPrompt({ on: (_, fn) => { listener = fn } }, {
      readPrefix: () => {
        prefixReads += 1
        return [userMessage('retained')]
      },
    })
    const opts: PromptStreamOptions = { purpose: 'compaction', messages: [userMessage('already replaced')] }
    for await (const _chunk of listener(opts, once)) {  }
    expect(prefixReads).toBe(0)
  })
})
