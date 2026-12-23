/**
 * Wire mapper fidelity: identity is system[0], thinking replay is verbatim, and tool JSON is parsed once at block stop.
 * Cache breakpoints are on by default (at most four); usage counters are disjoint and streams are line-oriented.
 */

import { describe, expect, it } from 'vitest'
import { BlockAssembler, createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock as HarnessContentBlock,
  ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, Message } from '../../../src/host/common/llm-compat.ts'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../../src/host/common/llm-compat.ts'
import {
  CLAUDE_CODE_IDENTITY_TEXT,
  CLAUDE_CODE_TOOL_NAMES,
  DEFAULT_THINKING_BUDGETS,
  MAX_REQUEST_IMAGE_BYTES,
  MAX_SINGLE_REQUEST_IMAGE_BYTES,
  adjustMaxTokensForThinking,
  assertStreamComplete,
  buildClaudeRequestBody,
  buildClaudeSystemBlocks,
  MAX_CACHE_BREAKPOINTS,
  canonicalClaudeToolName,
  claudeBodyBindsThinking,
  claudeBodyHasClearAt,
  clampReasoning,
  clampThinkingBudgetToAnswerRoom,
  claudeOriginalToolName,
  claudeThinking,
  countClaudeCacheBreakpoints,
  claudeToolNames,
  claudeWireToolName,
  claudeRequestThinks,
  closeStream,
  createStreamState,
  leadingSystemText,
  MANY_IMAGE_EDGE,
  MANY_IMAGE_THRESHOLD,
  MAX_IMAGE_EDGE,
  offloadOldestRequestImages,
  processStreamLine,
  requestImageEdgeLimit,
  requestImageEdgeTarget,
  resolveMaxTokens,
  resolveRequestImages,
  thinkingBudgetForLevel,
  thinkingRequestedOff,
  type AttachmentImageReader,
  type ClaudeStreamState,
  type ResolvedRequestImages,
} from '../../../src/host/providers/claude/mapper.ts'
import { claudeThinkingMode, maxOutputTokensFor, resolveClaudeModel, type ClaudeModelEntry } from '../../../src/host/providers/claude/model-catalog.ts'
import { DEFAULT_MAX_TOKENS, PROVIDER_ID } from '../../../src/host/providers/claude/types.ts'

function options(overrides: Record<string, unknown> = {}): GenerateOptions {
  return {
    provider: PROVIDER_ID,
    model: 'claude-sonnet-4-6',
    messages: [
      { role: 'system', source: { kind: PLUGIN_MESSAGE_SOURCE_KIND }, content: [{ type: 'text', text: 'You are DSH.' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] },
    ],
    ...overrides,
  } as unknown as GenerateOptions
}

function body(overrides: Record<string, unknown> = {}, request: Record<string, unknown> = {}): Record<string, unknown> {
  return buildClaudeRequestBody(options(overrides), undefined, request)
}

/**
 * Explicit table because no shipped row is non-thinking; an unknown id inherits the current-model template.
 */
const NON_THINKING_CATALOG: ClaudeModelEntry[] = [{
  id: 'claude-plain-x',
  name: 'Claude Plain X',
  contextWindow: 200_000,
  maxTokens: 32_768,
  supportsImage: true,
  supportsTemperature: true,
  thinkingMode: 'none',
  reasoningEfforts: [],
  canDisableThinking: false,
}]

function thinkingOf(built: Record<string, unknown>): Record<string, unknown> | undefined {
  return built.thinking as Record<string, unknown> | undefined
}

function outputConfigOf(built: Record<string, unknown>): Record<string, unknown> | undefined {
  return built.output_config as Record<string, unknown> | undefined
}

function systemBlocksOf(built: Record<string, unknown>): Array<Record<string, unknown>> {
  return built.system as Array<Record<string, unknown>>
}

function messagesOf(built: Record<string, unknown>): Array<{ role: string; content: Array<Record<string, unknown>> }> {
  return built.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>
}

/** One SSE event, as the LINE PAIR the wire actually sends. */
function eventLines(event: unknown): string[] {
  const type = (event as { type?: unknown }).type
  return ['event: ' + String(type), 'data: ' + JSON.stringify(event)]
}

function feed(lines: readonly string[], state: ClaudeStreamState) {
  const chunks = []
  for (const line of lines) chunks.push(...processStreamLine(line, state))
  return chunks
}

function assemble(chunks: readonly ReturnType<typeof closeStream>[number][]) {
  const assembler = new BlockAssembler()
  for (const chunk of chunks) assembler.push(chunk)
  return assembler
}

const START_USAGE = {
  input_tokens: 12,
  cache_creation_input_tokens: 3,
  cache_read_input_tokens: 4,
  output_tokens: 1,
}

function messageStart(usage: Record<string, unknown> = START_USAGE): unknown {
  return {
    type: 'message_start',
    message: {
      id: 'msg_01',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage,
    },
  }
}

describe('Claude request body', () => {
  it('posts a streaming Messages body with the resolved cap and no thinking for a non-thinking model', () => {
    // An id this line has never heard of inherits the current-model template and DOES reason,
    // so a non-thinking model must come from an explicit table; the shipped catalog has no such row.
    const built = body({ model: 'claude-plain-x', maxTokens: 4096 }, { catalog: NON_THINKING_CATALOG })
    expect(built.model).toBe('claude-plain-x')
    // 4096 is the caller's cap AND the ceiling, so it is what goes on the wire.
    expect(built.max_tokens).toBe(4096)
    expect(built.stream).toBe(true)
    expect(built.thinking).toBeUndefined()
    expect(built.output_config).toBeUndefined()
    // The tail carries the cache marker because caching is the default.
    // The leading system prompt folds into the top-level system field, never messages[0].
    expect(messagesOf(built)).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral', ttl: '5m' } }] },
    ])
    expect(claudeThinkingMode('claude-plain-x', NON_THINKING_CATALOG)).toBe('none')
  })

  it('resolves an absent caller cap to the MODEL cap, never to zero', () => {
    // Trap 1 from the catalog's RULE 4: a 0 here would make the thinking budget
    // the entire response ceiling.
    expect(buildClaudeRequestBody(options({ model: 'claude-haiku-4-5', reasoningEffort: 'medium' as ReasoningEffortId })).max_tokens)
      .toBe(maxOutputTokensFor('claude-haiku-4-5'))
    expect(maxOutputTokensFor('claude-haiku-4-5')).toBe(64_000)
    expect(resolveMaxTokens(options({ model: 'claude-haiku-4-5' }))).toBe(64_000)
    // An unknown id inherits the CURRENT-MODEL template, so its cap is the
    // current generation's 128K rather than this line's older default.
    expect(resolveMaxTokens(options({ model: 'claude-unknown-x' }))).toBe(128_000)
  })

  it('strips $schema from a tool input_schema and keeps the rest of the schema', () => {
    const built = body({
      tools: [{
        name: 'run_code',
        description: 'run',
        parameters: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          properties: { code: { type: 'string' } },
          required: ['code'],
        },
      }],
    })
    // The LAST tool is marked (it is the only one), so the tool table sits
    // inside the cached prefix.
    expect(built.tools).toEqual([{
      name: 'run_code',
      description: 'run',
      input_schema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
      cache_control: { type: 'ephemeral', ttl: '5m' },
    }])
  })

  it('omits tools entirely when the caller offers none', () => {
    expect(body().tools).toBeUndefined()
    expect(body({ tools: [] }).tools).toBeUndefined()
  })
})

describe('The Claude Code identity block', () => {
  it('is system[0] even when the caller states NO system prompt at all', () => {
    const built = buildClaudeRequestBody(options({
      system: undefined,
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }],
    }) as unknown as GenerateOptions)
    const system = systemBlocksOf(built)
    expect(system).toHaveLength(1)
    // With no caller prompt the identity block IS the last block, so the default
    // breakpoint lands on it.
    expect(system[0]).toEqual({ type: 'text', text: CLAUDE_CODE_IDENTITY_TEXT, cache_control: { type: 'ephemeral', ttl: '5m' } })
    expect(system[0]!.text).toBe("You are Claude Code, Anthropic's official CLI for Claude.")
  })

  it('is always block 0, with the caller prompt folded into block 1', () => {
    const built = body()
    const system = systemBlocksOf(built)
    expect(system).toHaveLength(2)
    expect(system[0]).toEqual({ type: 'text', text: CLAUDE_CODE_IDENTITY_TEXT })
    expect(system[1]).toEqual({ type: 'text', text: 'You are DSH.', cache_control: { type: 'ephemeral', ttl: '5m' } })
  })

  it('folds leading system prompt into block 1 and keeps mid-conversation system in place as a reminder without a system role on the wire', () => {
    const built = buildClaudeRequestBody(options({
      system: 'Header prompt.',
      messages: [
        { role: 'system', source: { kind: PLUGIN_MESSAGE_SOURCE_KIND }, content: [{ type: 'text', text: 'First system turn.' }] },
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
        { role: 'system', source: { kind: PLUGIN_MESSAGE_SOURCE_KIND }, content: [{ type: 'text', text: 'Later system turn.' }] },
      ],
    }) as unknown as GenerateOptions)
    const system = systemBlocksOf(built)
    expect(system).toHaveLength(2)
    // Only the leading system prompt enters block 1; the mid-conversation delta
    // stays in place so the top-level cached system prefix is never rewritten.
    expect(system[1]!.text).toBe('Header prompt.\n\nFirst system turn.')
    // No system role survives on the wire; the mid-conversation system turns into
    // an in-place <system-reminder> merged into the user turn.
    expect(messagesOf(built).map((message) => message.role)).toEqual(['user'])
    expect(messagesOf(built)[0]!.content).toEqual([
      { type: 'text', text: 'hi' },
      { type: 'text', text: '<system-reminder>\nLater system turn.\n</system-reminder>', cache_control: { type: 'ephemeral', ttl: '5m' } },
    ])
    expect(leadingSystemText(options())).toBe('You are DSH.')
    expect(leadingSystemText(options({ messages: [] }) as unknown as GenerateOptions)).toBeUndefined()
  })

  it('places the ephemeral cache marker on the LAST system block, by default', () => {
    // Cache markers are ON by default: without one the server caches nothing, so every turn is billed as fresh input.
    // Only an explicit `false` opts out.
    const on = body()
    const system = systemBlocksOf(on)
    // The marker goes on the LAST block, so it also covers the identity block
    // above it; marking the identity block alone would cache what never changes.
    expect(system[0]).toEqual({ type: 'text', text: CLAUDE_CODE_IDENTITY_TEXT })
    expect(system[1]).toEqual({ type: 'text', text: 'You are DSH.', cache_control: { type: 'ephemeral', ttl: '5m' } })

    expect(JSON.stringify(buildClaudeRequestBody(options(), undefined, { cacheControl: false }))).not.toContain('cache_control')

    const solo = buildClaudeSystemBlocks(options({ system: undefined, messages: [] }) as unknown as GenerateOptions)
    expect(solo).toHaveLength(1)
    expect(solo[0]!.cache_control).toEqual({ type: 'ephemeral', ttl: '5m' })
    const soloOff = buildClaudeSystemBlocks(options({ system: undefined, messages: [] }) as unknown as GenerateOptions, false)
    expect(soloOff[0]!.cache_control).toBeUndefined()
  })
})

describe('Prompt-cache breakpoints', () => {
  const TOOLS = [
    { name: 'read', description: 'read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    { name: 'bash', description: 'run a command', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
  ]

  /** A conversation deep enough that the prefix is worth caching. */
  function busyMessages(): unknown[] {
    const messages: unknown[] = [
      { role: 'system', source: { kind: PLUGIN_MESSAGE_SOURCE_KIND }, content: [{ type: 'text', text: 'You are DSH.' }] },
    ]
    for (let turn = 0; turn < 6; turn++) {
      messages.push({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'question ' + turn }] })
      messages.push({
        role: 'assistant',
        source: { kind: 'model', provider: PROVIDER_ID, model: 'claude-opus-5-5' },
        content: [{ type: 'text', text: 'answer ' + turn }],
      })
    }
    messages.push({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'and now?' }] })
    return messages
  }

  it('marks all three sites on a DEFAULT request, with no option stated', () => {
    // The plain call the adapter makes, with no caller option: cache breakpoints must appear by default.
    const built = buildClaudeRequestBody(options({
      model: 'claude-opus-5-5',
      tools: TOOLS,
    }) as unknown as GenerateOptions)

    // (1) the LAST system block — the head of the cached prefix. Opus 5.5
    // supports mid-conversation system messages, but this one is the loop's
    // LEADING prompt, so it folds into the top-level field rather than taking
    // the forbidden messages[0] position.
    const system = systemBlocksOf(built)
    expect(system).toHaveLength(2)
    expect(system[0]!.text).toBe(CLAUDE_CODE_IDENTITY_TEXT)
    expect(system[0]!.cache_control).toBeUndefined()
    expect(system[1]!.cache_control).toEqual({ type: 'ephemeral', ttl: '5m' })

    // (2) the last block of the LAST user message — what caches history.
    const messages = messagesOf(built)
    const lastUser = messages[messages.length - 1]!
    expect(lastUser.role).toBe('user')
    expect(lastUser.content[lastUser.content.length - 1]!.cache_control).toEqual({ type: 'ephemeral', ttl: '5m' })

    const tools = built.tools as Array<Record<string, unknown>>
    expect(tools).toHaveLength(2)
    expect(tools[0]!.cache_control).toBeUndefined()
    expect(tools[1]!.cache_control).toEqual({ type: 'ephemeral', ttl: '5m' })

    expect(countClaudeCacheBreakpoints(built)).toBe(3)
  })

  it('skips the tool breakpoint when a globally scoped system block exists', () => {
    // Fixes the "a global block was found after content with a narrower cache
    // scope" 400: with a subscription (first-party) request the static system
    // block is globally scoped, and the wire renders tools before system, so a
    // plain tool marker would sit ahead of the global block. The global
    // breakpoint already covers those declarations, so no tool marker is sent.
    const built = body(
      { model: 'claude-opus-5-5', system: 'static prompt', tools: TOOLS },
      {
        firstParty: {
          version: '2.1.330',
          deviceId: 'device',
          accountUuid: 'account',
          context: { sessionUuid: 'session', promptUuid: 'prompt', promptIndex: 0, turnIndex: 1 },
        },
      },
    )
    const system = systemBlocksOf(built)
    expect(system.some((block) => (block.cache_control as { scope?: string } | undefined)?.scope === 'global')).toBe(true)
    const tools = built.tools as Array<Record<string, unknown>>
    expect(tools[0]!.cache_control).toBeUndefined()
    expect(tools[1]!.cache_control).toBeUndefined()
  })

  it('marks the LAST of two system blocks for a model that FOLDS its system messages', () => {
    // Sonnet 4.6 is not on the vendor's mid-conversation list, so its
    // historical system message is folded into the top-level field and the
    // array holds the identity block AND that prompt.
    const built = buildClaudeRequestBody(options({
      model: 'claude-sonnet-4-6',
      tools: TOOLS,
    }) as unknown as GenerateOptions)

    const system = systemBlocksOf(built)
    expect(system).toHaveLength(2)
    expect(system[0]!.text).toBe(CLAUDE_CODE_IDENTITY_TEXT)
    expect(system[0]!.cache_control).toBeUndefined()
    expect(system[1]!.cache_control).toEqual({ type: 'ephemeral', ttl: '5m' })
    expect(countClaudeCacheBreakpoints(built)).toBe(3)
  })

  it('marks the tool_result block of a tool-using turn — the turn caching matters most', () => {
    // The shape the loop actually sends after a tool call: assistant turn with a
    // tool_use, then a USER turn whose only block is that call's tool_result.
    const built = buildClaudeRequestBody(options({
      model: 'claude-opus-5-5',
      tools: TOOLS,
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'list the files' }] },
        {
          role: 'assistant',
          source: { kind: 'model', provider: PROVIDER_ID, model: 'claude-opus-5-5' },
          content: [
            { type: 'text', text: 'Listing now.' },
            { type: 'tool-call', id: 'toolu_01', name: 'bash', arguments: '{"command":"ls"}' },
          ],
        },
        {
          role: 'tool',
          source: { kind: 'tool' },
          toolCallId: 'toolu_01',
          content: [{ type: 'text', text: 'a.txt' }],
        },
      ],
    }) as unknown as GenerateOptions)

    const messages = messagesOf(built)
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user'])
    const toolResult = messages[2]!.content[0]!
    expect(toolResult.type).toBe('tool_result')
    expect(toolResult.cache_control).toEqual({ type: 'ephemeral', ttl: '5m' })
    expect(messages[0]!.content[0]!.cache_control).toEqual({ type: 'ephemeral', ttl: '5m' })
  })

  it('marks the block that SURVIVES the same-role merge, not the one it swallowed', () => {
    // Two user turns in a row (an injected notice then the real turn) merge into
    // one. Marking before the merge would put the marker on the notice, which is
    // not the tail of the merged turn and therefore caches the wrong prefix.
    const built = buildClaudeRequestBody(options({
      model: 'claude-opus-5-5',
      messages: [
        { role: 'user', source: { kind: PLUGIN_MESSAGE_SOURCE_KIND }, content: [{ type: 'text', text: 'context notice' }] },
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'the real turn' }] },
      ],
    }) as unknown as GenerateOptions)

    const messages = messagesOf(built)
    expect(messages).toHaveLength(1)
    expect(messages[0]!.content).toEqual([
      { type: 'text', text: 'context notice' },
      { type: 'text', text: 'the real turn', cache_control: { type: 'ephemeral', ttl: '5m' } },
    ])
  })

  it('never exceeds the wire limit of 4 breakpoints on a busy conversation with images', () => {
    const images: ResolvedRequestImages = new Map([['att-1', { kind: 'inline', mediaType: 'image/png', data: 'AAAA' }]])
    const built = buildClaudeRequestBody(options({
      model: 'claude-opus-5-5',
      tools: TOOLS,
      messages: [
        ...busyMessages(),
        {
          role: 'user',
          source: { kind: 'user' },
          content: [
            { type: 'text', text: 'what is in this?' },
            { type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 3, name: 'shot.png' } },
          ],
        },
      ],
    }) as unknown as GenerateOptions, images)

    // The raw wire limit, not a magic three: marking one site twice would pass a
    // "<= 3" assertion written by hand.
    expect(countClaudeCacheBreakpoints(built)).toBeLessThanOrEqual(MAX_CACHE_BREAKPOINTS)
    expect(MAX_CACHE_BREAKPOINTS).toBe(4)
    expect(countClaudeCacheBreakpoints(built)).toBe(4)
    const messages = messagesOf(built)
    const lastBlock = messages[messages.length - 1]!.content.at(-1)!
    expect(lastBlock.type).toBe('image')
    expect(lastBlock.cache_control).toEqual({ type: 'ephemeral', ttl: '5m' })
  })

  it('retains the preceding user breakpoint when an old foreign history advances', () => {
    const history: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'old Kimi question' }] },
      { role: 'assistant', source: { kind: 'model', provider: 'kimi-code' }, content: [{ type: 'text', text: 'old answer' }] },
      { role: 'user', content: [{ type: 'text', text: 'first Claude question' }] },
    ]
    const first = body({ messages: history })
    const next = body({ messages: [...history, { role: 'assistant', content: [{ type: 'text', text: 'answer' }] }, { role: 'user', content: [{ type: 'text', text: 'next question' }] }] })
    const firstTail = messagesOf(first).at(-1)!.content[0]!
    const nextPrevious = messagesOf(next)[2]!.content[0]!
    expect(firstTail.cache_control).toEqual({ type: 'ephemeral', ttl: '5m' })
    expect(nextPrevious).toEqual(firstTail)
    expect(countClaudeCacheBreakpoints(next)).toBeLessThanOrEqual(MAX_CACHE_BREAKPOINTS)
  })

  it('leaves the request uncached with no marker anywhere when a caller opts out', () => {
    const built = buildClaudeRequestBody(options({ model: 'claude-opus-5-5', tools: TOOLS }) as unknown as GenerateOptions, undefined, { cacheControl: false })
    expect(countClaudeCacheBreakpoints(built)).toBe(0)
    expect(JSON.stringify(built)).not.toContain('cache_control')
  })

  it('appends a wire-only user continuation when the history ends on an assistant turn', () => {
    const built = buildClaudeRequestBody(options({
      model: 'claude-opus-5-5',
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
        { role: 'assistant', source: { kind: 'model', provider: PROVIDER_ID, model: 'claude-opus-5-5' }, content: [{ type: 'text', text: 'partial' }] },
      ],
    }) as unknown as GenerateOptions)
    const messages = messagesOf(built)
    expect(messages.map(message => message.role)).toEqual(['user', 'assistant', 'user'])
    expect(messages.at(-1)!.content[0]!.text).toBe('Continue from where you left off.')
    expect(messages[0]!.content[0]!.cache_control).toEqual({ type: 'ephemeral', ttl: '5m' })
    expect(messages.at(-1)!.content[0]!.cache_control).toEqual({ type: 'ephemeral', ttl: '5m' })
    expect(countClaudeCacheBreakpoints(built)).toBe(3)
  })
})

describe('Thinking dispatch - the four catalog cases', () => {
  it('mid-convo sends adaptive+block_binding AND output_config.effort', () => {
    expect(claudeThinkingMode('claude-opus-5')).toBe('mid-convo')
    const built = body({ model: 'claude-opus-5', reasoningEffort: 'medium' as ReasoningEffortId })
    expect(thinkingOf(built)).toEqual({
      type: 'adaptive',
      display: 'summarized',
      block_binding: { prefix_mismatch_behavior: 'drop_block' },
    })
    expect(outputConfigOf(built)).toEqual({ effort: 'medium' })
  })

  it('honors thinking off on a mid-convo model that accepts it, and defaults other efforts to high', () => {
    // Opus 5 accepts disabled at high or below; no effort is sent on that path.
    const off = body({ model: 'claude-opus-5', reasoningEffort: 'none' as ReasoningEffortId })
    expect(thinkingOf(off)).toEqual({ type: 'disabled' })
    expect(outputConfigOf(off)).toBeUndefined()

    const unnamed = body({ model: 'claude-opus-5' })
    expect(outputConfigOf(unnamed)).toEqual({ effort: 'high' })
  })

  it('sends Claude Sonnet 5.5 the bound adaptive form, never disabled, never a temperature', () => {
    const named = body({ model: 'claude-sonnet-5-5', reasoningEffort: 'xhigh' as ReasoningEffortId, temperature: 0.2 })
    expect(thinkingOf(named)).toEqual({
      type: 'adaptive',
      display: 'summarized',
      block_binding: { prefix_mismatch_behavior: 'drop_block' },
    })
    expect(outputConfigOf(named)).toEqual({ effort: 'xhigh' })
    // Documented 400s on this model: a non-default temperature, and 'disabled'.
    expect(named.temperature).toBeUndefined()
    const off = body({ model: 'claude-sonnet-5-5', reasoningEffort: 'none' as ReasoningEffortId })
    expect(JSON.stringify(off)).not.toContain('disabled')
    // Nothing named -> high, which is this model's documented default.
    expect(outputConfigOf(body({ model: 'claude-sonnet-5-5' }))).toEqual({ effort: 'high' })
  })

  it('reports block_binding off the built body, which is what licenses its beta', () => {
    expect(claudeBodyBindsThinking(body({ model: 'claude-sonnet-5-5' }))).toBe(true)
    expect(claudeBodyBindsThinking(body({ model: 'claude-opus-5' }))).toBe(true)
    expect(claudeBodyBindsThinking(body({ model: 'claude-sonnet-4-6' }))).toBe(false)
    expect(claudeBodyBindsThinking(body({ model: 'claude-opus-5-5' }))).toBe(true)
    // An unknown id inherits the current-model template, which is a
    // prefix-check model: the binding is sent, so the beta that licenses it
    // is sent too.
    expect(claudeBodyBindsThinking(body({ model: 'claude-does-not-exist' }))).toBe(true)
    // A table that says the model does not reason sends no thinking field at
    // all, and therefore no binding.
    expect(claudeBodyBindsThinking(body({ model: 'claude-plain-x' }, { catalog: NON_THINKING_CATALOG }))).toBe(false)
  })

  it('binds Opus 5.5 thinking to its prefix WITHOUT forcing an effort', () => {
    // Documented prefix-check model: on accounts created on or after
    // 2026-08-31 a changed prefix (compaction, tool list, image offload) is a
    // 400 on every retry unless drop_block is set. It stays 'adaptive' because
    // mid-convo would force effort high over its documented medium default.
    const unnamed = body({ model: 'claude-opus-5-5' })
    expect(thinkingOf(unnamed)).toEqual({
      type: 'adaptive',
      display: 'summarized',
      block_binding: { prefix_mismatch_behavior: 'drop_block' },
    })
    expect(unnamed.output_config).toBeUndefined()
    expect(outputConfigOf(body({ model: 'claude-opus-5-5', reasoningEffort: 'low' as ReasoningEffortId }))).toEqual({ effort: 'low' })
  })

  it('adaptive sends the plain adaptive form, with output_config only when an effort was named', () => {
    expect(claudeThinkingMode('claude-sonnet-4-6')).toBe('adaptive')
    const named = body({ model: 'claude-sonnet-4-6', reasoningEffort: 'high' as ReasoningEffortId })
    expect(thinkingOf(named)).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(outputConfigOf(named)).toEqual({ effort: 'high' })

    const unnamed = body({ model: 'claude-sonnet-4-6' })
    expect(thinkingOf(unnamed)).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(unnamed.output_config).toBeUndefined()
    expect(JSON.stringify(named)).not.toContain('budget_tokens')
  })

  it('passes the catalog effort vocabulary through AS-IS, including xhigh and max', () => {
    // No convergence table exists on this line and none is wanted here.
    const xhigh = body({ model: 'claude-sonnet-4-6', reasoningEffort: 'xhigh' as ReasoningEffortId })
    expect(outputConfigOf(xhigh)).toEqual({ effort: 'xhigh' })
    const max = body({ model: 'claude-fable-5', reasoningEffort: 'max' as ReasoningEffortId })
    expect(outputConfigOf(max)).toEqual({ effort: 'max' })
  })

  it('budget sends enabled+budget_tokens, clamped to leave an answer inside the ceiling', () => {
    expect(claudeThinkingMode('claude-haiku-4-5')).toBe('budget')
    const built = body({ model: 'claude-haiku-4-5', reasoningEffort: 'medium' as ReasoningEffortId })
    expect(built.max_tokens).toBe(64_000)
    expect(thinkingOf(built)).toEqual({ type: 'enabled', budget_tokens: 8192, display: 'summarized' })

    const high = body({ model: 'claude-haiku-4-5', reasoningEffort: 'high' as ReasoningEffortId })
    expect(thinkingOf(high)).toEqual({ type: 'enabled', budget_tokens: 16_384, display: 'summarized' })
    // xhigh is clamped onto high for the BUDGET only; the field itself is not sent.
    const xhigh = body({ model: 'claude-haiku-4-5', reasoningEffort: 'xhigh' as ReasoningEffortId })
    expect(thinkingOf(xhigh)).toEqual({ type: 'enabled', budget_tokens: 16_384, display: 'summarized' })
  })

  it('keeps the budget inside a small caller cap rather than letting it eat the ceiling', () => {
    // 100 + 8192 = 8292 of ceiling; the wire clamp leaves 1024 tokens of answer.
    const tiny = body({ model: 'claude-haiku-4-5', reasoningEffort: 'medium' as ReasoningEffortId, maxTokens: 100 })
    expect(tiny.max_tokens).toBe(8292)
    expect(thinkingOf(tiny)).toEqual({ type: 'enabled', budget_tokens: 7268, display: 'summarized' })
    // Below 1024 of ceiling there is no answer room at all, so the budget floors
    // at 0 and the request carries no thinking worth having. The clamp is on the
    // WIRE budget; the ceiling itself is never rewritten down.
    const absurd = adjustMaxTokensForThinking(1, 64_000, 'medium')
    expect(absurd.maxTokens).toBe(8193)
    expect(absurd.thinkingBudget).toBe(8192)
    expect(clampThinkingBudgetToAnswerRoom(8192, 1)).toBe(0)
    expect(clampThinkingBudgetToAnswerRoom(8192, 1024)).toBe(0)
    expect(clampThinkingBudgetToAnswerRoom(8192, 1025)).toBe(1)
    const floor = body({ model: 'claude-haiku-4-5', reasoningEffort: 'medium' as ReasoningEffortId, maxTokens: 1 })
    expect(floor.max_tokens).toBe(8193)
    expect(thinkingOf(floor)).toEqual({ type: 'enabled', budget_tokens: 7169, display: 'summarized' })
  })

  it('none sends NO thinking field at all', () => {
    const built = body({ model: 'claude-plain-x', reasoningEffort: 'high' as ReasoningEffortId }, { catalog: NON_THINKING_CATALOG })
    expect('thinking' in built).toBe(false)
    expect('output_config' in built).toBe(false)
  })

  it('sends the disable request only where the model allows it', () => {
    const haiku = body({ model: 'claude-haiku-4-5', reasoningEffort: 'none' as ReasoningEffortId })
    expect(thinkingOf(haiku)).toEqual({ type: 'disabled' })
    expect(haiku.output_config).toBeUndefined()
    const sonnet = body({ model: 'claude-sonnet-4-6', reasoningEffort: 'off' as ReasoningEffortId })
    expect(thinkingOf(sonnet)).toEqual({ type: 'disabled' })

    const fable = body({ model: 'claude-fable-5', reasoningEffort: 'none' as ReasoningEffortId })
    expect(thinkingOf(fable)).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(JSON.stringify(fable)).not.toContain('disabled')
    expect(thinkingRequestedOff('none')).toBe(true)
    expect(thinkingRequestedOff('NONE')).toBe(true)
    expect(thinkingRequestedOff('disabled')).toBe(true)
    expect(thinkingRequestedOff('minimal')).toBe(false)
    expect(thinkingRequestedOff(undefined)).toBe(false)
  })

  it('reports the same dispatch through claudeThinking() as through the body', () => {
    expect(claudeThinking('claude-opus-5', 'low', 'low', 1000)).toEqual({
      thinking: { type: 'adaptive', display: 'summarized', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
      outputConfig: { effort: 'low' },
    })
    expect(claudeThinking('claude-sonnet-5', undefined, 'medium', 1000)).toEqual({
      thinking: { type: 'adaptive', display: 'summarized' },
    })
    expect(claudeThinking('claude-opus-4-5', 'high', 'high', 64_000)).toEqual({
      thinking: { type: 'enabled', budget_tokens: 16_384, display: 'summarized' },
    })
    expect(claudeThinking('claude-plain-x', 'high', 'high', 1000, undefined, NON_THINKING_CATALOG)).toEqual({})
  })
})

describe('Thinking budget arithmetic (transcribed from the catalog)', () => {
  it('carries the reference table and the xhigh/max clamp', () => {
    expect(DEFAULT_THINKING_BUDGETS).toEqual({ minimal: 1024, low: 2048, medium: 8192, high: 16_384 })
    expect(clampReasoning('xhigh')).toBe('high')
    expect(clampReasoning('max')).toBe('high')
    expect(clampReasoning('LOW')).toBe('low')
    expect(clampReasoning('')).toBeUndefined()
    expect(clampReasoning(undefined)).toBeUndefined()
    expect(thinkingBudgetForLevel('minimal')).toBe(1024)
    expect(thinkingBudgetForLevel('xhigh')).toBe(16_384)
    expect(thinkingBudgetForLevel('max')).toBe(16_384)
    expect(thinkingBudgetForLevel('unknown-level')).toBeUndefined()
    expect(thinkingBudgetForLevel('high', { high: 4096 })).toBe(4096)
    expect(thinkingBudgetForLevel(undefined)).toBeUndefined()
  })

  it('adjusts the ceiling the way the reference does, in both branches', () => {
    expect(adjustMaxTokensForThinking(undefined, 64_000, 'medium'))
      .toEqual({ maxTokens: 64_000, thinkingBudget: 8192 })
    expect(adjustMaxTokensForThinking(4096, 64_000, 'medium'))
      .toEqual({ maxTokens: 12_288, thinkingBudget: 8192 })
    expect(adjustMaxTokensForThinking(200_000, 64_000, 'medium'))
      .toEqual({ maxTokens: 64_000, thinkingBudget: 8192 })
  })

  it('shrinks the budget when the ceiling itself is too small for it', () => {
    expect(adjustMaxTokensForThinking(4096, 4096, 'medium'))
      .toEqual({ maxTokens: 4096, thinkingBudget: 3072 })
    expect(adjustMaxTokensForThinking(undefined, 2048, 'medium'))
      .toEqual({ maxTokens: 2048, thinkingBudget: 1024 })
    expect(clampThinkingBudgetToAnswerRoom(8192, 4096)).toBe(3072)
    expect(clampThinkingBudgetToAnswerRoom(8192, 1)).toBe(0)
    expect(clampThinkingBudgetToAnswerRoom(8192, 64_000)).toBe(8192)
  })

  it('does not walk into trap 1: an undefined cap is never coerced to zero', () => {
    // The wrong implementation returns maxTokens === thinkingBudget (8192), which
    // leaves the answer nothing at all.
    const adjusted = adjustMaxTokensForThinking(undefined, 64_000, 'medium')
    expect(adjusted.maxTokens).not.toBe(0)
    expect(adjusted.maxTokens).toBeGreaterThan(adjusted.thinkingBudget!)
  })
})

describe('The response ceiling', () => {
  it('is inflated by the thinking budget ONLY for a request that will think', () => {
    const plain = body({ model: 'claude-plain-x', maxTokens: 4096 }, { catalog: NON_THINKING_CATALOG })
    expect(plain.max_tokens).toBe(4096)
    expect(claudeRequestThinks('claude-plain-x', 'high', NON_THINKING_CATALOG)).toBe(false)

    const thinking = body({ model: 'claude-haiku-4-5', reasoningEffort: 'medium' as ReasoningEffortId, maxTokens: 4096 })
    expect(thinking.max_tokens).toBe(12_288)
    expect(claudeRequestThinks('claude-haiku-4-5', 'medium')).toBe(true)

    // ...unless the caller turned it off on a model that allows that, in which
    // case the cap is the caller's again and the budget is not spent.
    const disabled = body({ model: 'claude-haiku-4-5', reasoningEffort: 'none' as ReasoningEffortId, maxTokens: 4096 })
    expect(disabled.max_tokens).toBe(4096)
    expect(thinkingOf(disabled)).toEqual({ type: 'disabled' })
    expect(claudeRequestThinks('claude-haiku-4-5', 'none')).toBe(false)

    // A model that forbids the disable request still thinks, so its ceiling still
    // grows even though the caller asked for no thinking.
    const forced = body({ model: 'claude-sonnet-4-6', reasoningEffort: 'none' as ReasoningEffortId, maxTokens: 4096 })
    expect(thinkingOf(forced)).toEqual({ type: 'disabled' })
    const midConvo = body({ model: 'claude-opus-5', reasoningEffort: 'none' as ReasoningEffortId, maxTokens: 4096 })
    expect(midConvo.max_tokens).toBe(4096)
    expect(thinkingOf(midConvo)!.type).toBe('disabled')
    expect(claudeRequestThinks('claude-opus-5', 'none')).toBe(false)
  })

  it('never lets the ceiling exceed the model cap or fall below the caller cap', () => {
    const high = body({ model: 'claude-fable-5', reasoningEffort: 'high' as ReasoningEffortId, maxTokens: 200_000 })
    expect(high.max_tokens).toBe(128_000)
    const defaulted = body({ model: 'claude-fable-5' })
    expect(defaulted.max_tokens).toBe(128_000)
  })
})

describe('Temperature gating', () => {
  it('omits temperature whenever thinking is enabled', () => {
    const built = body({ model: 'claude-haiku-4-5', reasoningEffort: 'medium' as ReasoningEffortId, temperature: 0.4 })
    expect(thinkingOf(built)!.type).toBe('enabled')
    expect('temperature' in built).toBe(false)
  })

  it('omits temperature on a model whose catalog row forbids one', () => {
    const built = body({ model: 'claude-opus-4-7', temperature: 0.4 })
    expect(thinkingOf(built)!.type).toBe('adaptive')
    expect('temperature' in built).toBe(false)
  })

  it('sends temperature when the model accepts one and thinking is off', () => {
    const built = body({ model: 'claude-sonnet-4-6', reasoningEffort: 'none' as ReasoningEffortId, temperature: 0.4 })
    expect(thinkingOf(built)).toEqual({ type: 'disabled' })
    expect(built.temperature).toBe(0.4)

    const nonThinking = body({ model: 'claude-plain-x', temperature: 0.2 }, { catalog: NON_THINKING_CATALOG })
    expect(nonThinking.temperature).toBe(0.2)
    // An unknown id inherits the current-model template, which refuses a
    // temperature, so none is sent for it.
    expect(body({ model: 'claude-unknown-x', temperature: 0.2 }).temperature).toBeUndefined()
  })

  it('passes stop sequences through when the caller states them', () => {
    expect(body({ stop: ['\n\n', 'END'] }).stop_sequences).toEqual(['\n\n', 'END'])
    expect('stop_sequences' in body()).toBe(false)
  })
})

describe('Message projection', () => {
  it('sends an assistant tool call as tool_use with a PARSED input object', () => {
    const built = buildClaudeRequestBody(options({
      messages: [
        { role: 'assistant', source: { kind: 'model', provider: PROVIDER_ID, model: 'm' }, content: [
          { type: 'text', text: 'let me look' },
          { type: 'tool-call', id: 'toolu_1', name: 'read_file', arguments: '{"path":"a.txt","limit":10}' },
        ] },
        // A call is only legal on this wire when a result answers it; the
        // projection is what this test asserts, so the pair is completed here.
        { role: 'user', source: { kind: 'tool', callId: 'toolu_1' }, content: [
          { type: 'tool-result', toolCallId: 'toolu_1', content: [{ type: 'text', text: 'contents' }] },
        ] },
      ],
    }) as unknown as GenerateOptions)
    expect(messagesOf(built)[0]).toEqual({
      role: 'assistant',
      content: [
        { type: 'text', text: 'let me look' },
        { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.txt', limit: 10 } },
      ],
    })
    // The image-free text content stays a plain string elsewhere; this is the
    // assistant turn, whose content is always blocks.
    expect(typeof messagesOf(built)[0]!.content).not.toBe('string')
  })

  it('normalizes a foreign Responses tool id consistently with its tool result', () => {
    const foreign = 'call_4mt2LEbvc0DaBPCGP3dK5cvc|fc_0e3c3b45d14c8351016aea0c329d5887d2aa952cfd9841fc8c'
    const built = buildClaudeRequestBody(options({
      messages: [
        { role: 'assistant', source: { kind: 'model', provider: 'sub2api', model: 'gpt-6-astra' }, content: [
          { type: 'tool-call', id: foreign, name: 'read_file', arguments: '{"file_path":"a.txt"}' },
        ] },
        { role: 'user', source: { kind: 'tool', callId: foreign }, content: [
          { type: 'tool-result', toolCallId: foreign, content: [{ type: 'text', text: 'contents' }] },
        ] },
      ],
    }) as unknown as GenerateOptions)
    const messages = messagesOf(built)
    const toolUse = messages[0]!.content[0]!
    expect(toolUse.id).toMatch(/^[a-zA-Z0-9_-]+$/)
    expect(messages[1]!.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: toolUse.id })
  })

  it('places a tool result in a USER message, because this wire has no tool role', () => {
    const built = buildClaudeRequestBody(options({
      messages: [
        { role: 'assistant', source: { kind: 'model', provider: PROVIDER_ID, model: 'm' }, content: [
          { type: 'tool-call', id: 'toolu_1', name: 'Read', arguments: '{"file_path":"a.txt"}' },
        ] },
        { role: 'user', source: { kind: 'tool', callId: 'toolu_1' }, content: [
          { type: 'tool-result', toolCallId: 'toolu_1', content: [{ type: 'text', text: 'contents' }] },
        ] },
      ],
    }) as unknown as GenerateOptions)
    expect(messagesOf(built)).toEqual([
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'a.txt' } }] },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'contents', cache_control: { type: 'ephemeral', ttl: '5m' } }],
      },
    ])
  })

  it('marks an errored tool result and merges a run of consecutive user turns', () => {
    const built = buildClaudeRequestBody(options({
      messages: [
        // The two calls the results below answer: a result that follows no call
        // is rejected by the wire, and the mapper repairs the pairing.
        { role: 'assistant', source: { kind: 'model', provider: PROVIDER_ID, model: 'm' }, content: [
          { type: 'tool-call', id: 'a', name: 'Read', arguments: '{}' },
          { type: 'tool-call', id: 'b', name: 'Read', arguments: '{}' },
        ] },
        { role: 'user', source: { kind: 'tool', callId: 'a' }, content: [
          { type: 'tool-result', toolCallId: 'a', content: [{ type: 'text', text: 'boom' }], isError: true },
        ] },
        { role: 'user', source: { kind: 'tool', callId: 'b' }, content: [
          { type: 'tool-result', toolCallId: 'b', content: [{ type: 'text', text: 'fine' }] },
        ] },
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'and now?' }] },
      ],
    }) as unknown as GenerateOptions)
    const messages = messagesOf(built)
    expect(messages).toHaveLength(2)
    expect(messages[0]!.role).toBe('assistant')
    expect(messages[1]!.role).toBe('user')
    expect(messages[1]!.content).toEqual([
      { type: 'tool_result', tool_use_id: 'a', content: 'boom', is_error: true },
      { type: 'tool_result', tool_use_id: 'b', content: 'fine' },
      { type: 'text', text: 'and now?', cache_control: { type: 'ephemeral', ttl: '5m' } },
    ])
  })
})

describe('Thinking-block replay across a tool loop', () => {
  const FIRST_TURN_LINES = [
    ...eventLines(messageStart()),
    ...eventLines({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
    ...eventLines({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'I should list the directory first.' } }),
    ...eventLines({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-abc' } }),
    ...eventLines({ type: 'content_block_stop', index: 0 }),
    ...eventLines({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
    ...eventLines({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Listing now.' } }),
    ...eventLines({ type: 'content_block_stop', index: 1 }),
    ...eventLines({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_01', name: 'Bash', input: {} } }),
    ...eventLines({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"comm' } }),
    ...eventLines({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: 'and":"ls"}' } }),
    ...eventLines({ type: 'content_block_stop', index: 2 }),
    ...eventLines({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 42 } }),
    ...eventLines({ type: 'message_stop' }),
  ]

  it('replays a signed thinking block verbatim on the next turn, beside its tool result', () => {
    const tools = [{ name: 'bash', description: 'run', parameters: { type: 'object' } }]
    const names = claudeToolNames(tools)

    const state = createStreamState(names)
    const chunks = feed(FIRST_TURN_LINES, state)
    assertStreamComplete(state)
    const assembler = assemble(chunks)
    const blocks = assembler.blocks()
    expect(blocks.map((block) => block.type)).toEqual(['reasoning', 'text', 'tool-call'])
    expect(blocks[0]).toEqual({ type: 'reasoning', text: 'I should list the directory first.' })

    const call = blocks.find((block) => block.type === 'tool-call')
    if (call === undefined || call.type !== 'tool-call') throw new Error('no tool call assembled')
    // The call name is reported back in the CALLER's spelling, not the wire's.
    expect(call.name).toBe('bash')
    expect(call.arguments).toBe('{"command":"ls"}')

    const assistant = createAssistantMessage({
      content: blocks as HarnessContentBlock[],
      source: { provider: PROVIDER_ID, model: 'claude-sonnet-4-6', replayState: assembler.replayState },
    })
    // The harness 0.1.7 shape on purpose: a first-class role:'tool' message whose
    // content IS the result blocks and whose call id sits on the message. This is
    // what the loop actually sends, and mapping it as a plain user turn would
    // leave the tool_use above unanswered.
    const toolResult = createToolResultMessage({
      callId: call.id,
      content: [{ type: 'text', text: 'a.txt b.txt' }],
      isError: false,
    })

    const second = buildClaudeRequestBody(options({
      model: 'claude-sonnet-4-6',
      reasoningEffort: 'high' as ReasoningEffortId,
      tools,
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'list the files' }] },
        assistant,
        toolResult,
      ],
    }) as unknown as GenerateOptions, undefined, { toolNames: names })

    const messages = messagesOf(second)
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user'])
    // THE PROPERTY: the thinking block comes back with its exact text and its
    // exact signature. A replayed thinking block without its signature is a 400.
    expect(messages[1]!.content[0]).toEqual({
      type: 'thinking',
      thinking: 'I should list the directory first.',
      signature: 'sig-abc',
    })
    expect(messages[1]!.content[1]).toEqual({ type: 'text', text: 'Listing now.' })
    expect(messages[1]!.content[2]).toEqual({ type: 'tool_use', id: 'toolu_01', name: 'Bash', input: { command: 'ls' } })
    expect(messages[2]!.content).toEqual([
      { type: 'tool_result', tool_use_id: 'toolu_01', content: 'a.txt b.txt', cache_control: { type: 'ephemeral', ttl: '5m' } },
    ])
    expect(thinkingOf(second)).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(outputConfigOf(second)).toEqual({ effort: 'high' })
  })

  it('drops a thinking block with NO signature, and prefers the envelope payload over the block text', () => {
    const unsigned = buildClaudeRequestBody(options({
      messages: [
        { role: 'assistant', source: { kind: 'model', provider: PROVIDER_ID, model: 'm' }, content: [
          { type: 'reasoning', text: 'unsig' },
          { type: 'text', text: 'answer' },
        ] },
      ],
    }) as unknown as GenerateOptions)
    expect(messagesOf(unsigned)[0]!.content).toEqual([{ type: 'text', text: 'answer' }])

    const enveloped = buildClaudeRequestBody(options({
      messages: [
        {
          role: 'assistant',
          source: {
            kind: 'model',
            provider: PROVIDER_ID,
            model: 'claude-sonnet-4-6',
            replayState: {
              response: { provider: PROVIDER_ID },
              blocks: [
                { type: 'thinking', thinking: 'what the wire said', signature: 'sig-wire' },
                { type: 'text', text: 'answer' },
              ],
            },
          },
          content: [{ type: 'reasoning', text: 'a re-encoded copy' }, { type: 'text', text: 'answer' }],
        },
      ],
    }) as unknown as GenerateOptions)
    expect(messagesOf(enveloped)[0]!.content[0]).toEqual({
      type: 'thinking',
      thinking: 'what the wire said',
      signature: 'sig-wire',
    })
  })

  it('replays a redacted_thinking block too, and drops one with no payload', () => {
    const redacted = buildClaudeRequestBody(options({
      messages: [
        {
          role: 'assistant',
          source: {
            kind: 'model',
            provider: PROVIDER_ID,
            model: 'claude-sonnet-4-6',
            replayState: { response: {}, blocks: [{ type: 'redacted_thinking', data: 'ENCRYPTED_BLOB', signature: 'sig-r' }] },
          },
          content: [{ type: 'reasoning', text: '' }],
        },
      ],
    }) as unknown as GenerateOptions)
    expect(messagesOf(redacted)[0]!.content).toEqual([
      { type: 'redacted_thinking', data: 'ENCRYPTED_BLOB', signature: 'sig-r' },
    ])

    const payloadless = buildClaudeRequestBody(options({
      messages: [
        {
          role: 'assistant',
          source: { kind: 'model', provider: PROVIDER_ID, model: 'm', replayState: { response: {}, blocks: [{ type: 'redacted_thinking' }] } },
          content: [{ type: 'reasoning', text: '' }],
        },
      ],
    }) as unknown as GenerateOptions)
    // An empty assistant turn carries nothing at all on this wire.
    expect(messagesOf(payloadless)).toEqual([])
  })
})

describe('Tool-name normalization', () => {
  it('sends canonical spellings for known tools and leaves unknown names alone', () => {
    expect(CLAUDE_CODE_TOOL_NAMES).toContain('AskUserQuestion')
    expect(CLAUDE_CODE_TOOL_NAMES).toContain('TodoWrite')
    expect(CLAUDE_CODE_TOOL_NAMES).toHaveLength(17)
    expect(canonicalClaudeToolName('bash')).toBe('Bash')
    expect(canonicalClaudeToolName('WEBSEARCH')).toBe('WebSearch')
    expect(canonicalClaudeToolName(' todoWrite ')).toBe('TodoWrite')
    expect(canonicalClaudeToolName('run_code')).toBeUndefined()

    const built = body({
      tools: [
        { name: 'read', description: 'r', parameters: { type: 'object' } },
        { name: 'my_tool', description: 'm', parameters: { type: 'object' } },
        { name: 'WebSearch', description: 'w', parameters: { type: 'object' } },
      ],
    })
    expect((built.tools as Array<Record<string, unknown>>).map((tool) => tool.name))
      .toEqual(['Read', 'my_tool', 'WebSearch'])
  })

  it('maps a returned canonical name back to the caller spelling, by exact then case-insensitive match', () => {
    const names = claudeToolNames([{ name: 'read' }, { name: 'bash' }])
    expect(names.enabled).toBe(true)
    expect(claudeOriginalToolName('Read', names)).toBe('read')
    expect(claudeOriginalToolName('READ', names)).toBe('read')
    expect(claudeOriginalToolName('Bash', names)).toBe('bash')
    expect(claudeOriginalToolName('my_tool', names)).toBe('my_tool')
    expect(claudeOriginalToolName('Nope', names)).toBe('Nope')
    // Without a translation table the name passes through unchanged.
    expect(claudeOriginalToolName('Read')).toBe('Read')
    expect(claudeWireToolName('read')).toBe('Read')
    // An offered name the translation does not carry is still normalized by the
    // single-name rule, and a name in NO list keeps its spelling.
    expect(claudeWireToolName('grep', names)).toBe('Grep')
    expect(claudeWireToolName('my_tool', names)).toBe('my_tool')
    expect(claudeWireToolName('zzz', names)).toBe('zzz')
  })

  it('DISABLES normalization for a request whose tools would collide', () => {
    // Two offered tools that canonicalize onto one wire name: sending 'Read'
    // twice would make the reply unattributable, so the real names go out.
    const names = claudeToolNames([{ name: 'read' }, { name: 'READ' }])
    expect(names.enabled).toBe(false)
    const built = buildClaudeRequestBody(options({
      tools: [{ name: 'read', description: 'r', parameters: { type: 'object' } }, { name: 'READ', description: 'R', parameters: { type: 'object' } }],
    }) as unknown as GenerateOptions, undefined, { toolNames: names })
    expect((built.tools as Array<Record<string, unknown>>).map((tool) => tool.name)).toEqual(['read', 'READ'])

    const folded = claudeToolNames([{ name: 'bash' }, { name: 'Bash' }])
    expect(folded.enabled).toBe(false)
    expect(claudeWireToolName('bash', folded)).toBe('bash')
    expect(claudeWireToolName('Bash', folded)).toBe('Bash')
    expect(claudeToolNames([{ name: 'read' }, { name: 'write' }]).enabled).toBe(true)
  })

  it('uses the request translation for a replayed tool call and for the response side', () => {
    const names = claudeToolNames([{ name: 'bash' }])
    const built = buildClaudeRequestBody(options({
      tools: [{ name: 'bash', description: 'run', parameters: { type: 'object' } }],
      messages: [
        { role: 'assistant', source: { kind: 'model', provider: PROVIDER_ID, model: 'm' }, content: [
          { type: 'tool-call', id: 'toolu_9', name: 'bash', arguments: '{"command":"ls"}' },
        ] },
      ],
    }) as unknown as GenerateOptions, undefined, { toolNames: names })
    expect(messagesOf(built)[0]!.content[0]).toEqual({
      type: 'tool_use',
      id: 'toolu_9',
      name: 'Bash',
      input: { command: 'ls' },
    })

    const state = createStreamState(names)
    const chunks = feed([
      ...eventLines({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_9', name: 'Bash', input: {} } }),
      ...eventLines({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":"ls"}' } }),
      ...eventLines({ type: 'content_block_stop', index: 0 }),
    ], state)
    const block = chunks.find((chunk) => chunk.type === 'block-end')
    expect(block).toBeDefined()
    if (block === undefined || block.type !== 'block-end' || block.block.type !== 'tool-call') throw new Error('no tool-call block')
    expect(block.block.name).toBe('bash')
  })
})

describe('Request images', () => {
  const images: ResolvedRequestImages = new Map([
    ['att-1', { kind: 'inline', mediaType: 'image/png', data: 'AAAA' }],
    ['att-2', { kind: 'unavailable' }],
  ])

  it('inlines a durable image and turns an unreadable or unsupported one into visible text', () => {
    const built = buildClaudeRequestBody(options({
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [
          { type: 'text', text: 'look' },
          { type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 3, name: 'shot.png' } },
          { type: 'image', attachment: { attachmentId: 'att-2', mediaType: 'image/png', bytes: 3, name: 'gone.png' } },
          { type: 'image', attachment: { attachmentId: 'att-9', mediaType: 'image/tiff', bytes: 3, name: 'scan.tiff' }, data: 'data:image/tiff;base64,BBBB' },
        ] },
      ],
    }) as unknown as GenerateOptions, images)
    const content = messagesOf(built)[0]!.content
    expect(content[0]).toEqual({ type: 'text', text: 'look' })
    expect(content[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } })
    expect(String(content[2]!.text)).toContain('gone.png could not be read')
    expect(String(content[3]!.text)).toContain('scan.tiff uses image/tiff')
    expect(content[3]!.type).toBe('text')
  })

  it('inlines an image inside a tool result and takes the block-array form only then', () => {
    const built = buildClaudeRequestBody(options({
      messages: [
        { role: 'user', source: { kind: 'tool', callId: 'a' }, content: [
          { type: 'tool-result', toolCallId: 'a', content: [
            { type: 'text', text: 'screenshot follows' },
            { type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 3 } },
          ] },
        ] },
      ],
    }) as unknown as GenerateOptions, images)
    expect(messagesOf(built)[0]!.content[0]).toEqual({
      type: 'tool_result',
      tool_use_id: 'a',
      content: [
        { type: 'text', text: 'screenshot follows' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      ],
      cache_control: { type: 'ephemeral', ttl: '5m' },
    })
  })

  it('never sends an empty text block in an image tool result — an image-only result gets a placeholder', () => {
    // Upstream rejects empty text blocks, and a tool result stays in history, so an image-only result needs a placeholder.
    const built = buildClaudeRequestBody(options({
      messages: [
        { role: 'user', source: { kind: 'tool', callId: 'a' }, content: [
          { type: 'tool-result', toolCallId: 'a', content: [
            { type: 'text', text: '' },
            { type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 3 } },
          ] },
        ] },
      ],
    }) as unknown as GenerateOptions, images)
    const result = messagesOf(built)[0]!.content[0]!
    expect(result.content).toEqual([
      { type: 'text', text: '(see attached image)' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    ])
    expect(JSON.stringify(built)).not.toContain('"text":""')
  })

  it('strips unpaired surrogates from outbound text and keeps real emoji', () => {
    // A lone surrogate serializes as a `\uD83D` escape that upstream rejects as
    // invalid JSON; a tool output sliced mid-emoji is enough to produce one.
    const lone = 'cut here: \uD83D'
    const built = body({
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'ok 🙈 ' + lone }] },
      ],
    })
    const text = String(messagesOf(built)[0]!.content[0]!.text)
    expect(text).toBe('ok 🙈 cut here: ')
    expect(JSON.stringify(built)).not.toMatch(/\\ud83d"/i)
  })

  it('replaces the OLDEST images with a placeholder past the cap, leaving durable history untouched', () => {
    const durableMessages = [
      { role: 'user' as const, source: { kind: 'user' }, content: [
        { type: 'image' as const, attachment: { attachmentId: 'huge', mediaType: 'image/png', bytes: 9_000_000 } },
        { type: 'image' as const, attachment: { attachmentId: 'small', mediaType: 'image/png', bytes: 3 } },
      ] },
    ]
    const offloaded = offloadOldestRequestImages(options({ messages: durableMessages }) as unknown as GenerateOptions)
    const content = (offloaded.messages[0]!.content as unknown as Array<Record<string, unknown>>)
    expect(String(content[0]!.text)).toContain('[image omitted')
    expect(content[1]).toEqual(durableMessages[0]!.content[1])
    expect(durableMessages[0]!.content[0]).toEqual({ type: 'image', attachment: { attachmentId: 'huge', mediaType: 'image/png', bytes: 9_000_000 } })
    // Under the cap, nothing is rewritten at all: the same options object comes
    // back rather than a copy with a rewritten message.
    const small = options({ messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'image', data: 'AAA' }] }] }) as unknown as GenerateOptions
    expect(offloadOldestRequestImages(small)).toBe(small)
    expect(MAX_REQUEST_IMAGE_BYTES).toBe(8 * 1024 * 1024)
    expect(Math.ceil(9_000_000 / 3) * 4).toBeGreaterThan(MAX_REQUEST_IMAGE_BYTES)
  })
})

describe('Request image edge limits', () => {
  // Once a request carries more than twenty images, the wire rejects any image
  // whose side exceeds 2000 px. The 400 rejects the whole request, and history
  // keeps the image, so before this fix one wide screenshot (a 2904x1272
  // side-by-side comparison) in a long session made every later turn fail.

  const STORED = new Uint8Array([1, 2, 3])
  const VERSION = new Uint8Array([4, 5, 6, 7])

  function shot(id: string, width: number, height: number) {
    return { type: 'image', attachment: { attachmentId: id, mediaType: 'image/png', bytes: 3, width, height, name: id + '.png' } }
  }

  function history(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      role: 'user', source: { kind: 'user' }, content: [shot('small-' + index, 1440, 1100)],
    }))
  }

  /**
   * Call and image tool result together: the wire rejects a result that follows no call.
   */
  function wideToolResult() {
    return [
      {
        role: 'assistant',
        source: { kind: 'model', provider: PROVIDER_ID, model: 'm' },
        content: [{ type: 'tool-call', id: 'read', name: 'read_image', arguments: '{}' }],
      },
      {
        role: 'user',
        source: { kind: 'tool', callId: 'read' },
        content: [{ type: 'tool-result', toolCallId: 'read', content: [{ type: 'text', text: 'compare' }, shot('wide', 2904, 1272)] }],
      },
    ]
  }

  type Version = { width: number; height: number; mediaType: string; data: Uint8Array }

  function recordingReader(version?: (target: { width: number; height: number }) => Promise<Version>) {
    const reads: string[] = []
    const requests: Array<{ id: string; target: unknown }> = []
    const reader = {
      readImage: async (ref: { attachmentId: string }) => {
        reads.push(ref.attachmentId)
        return { ref, data: STORED }
      },
      readImageRequest: async (ref: { attachmentId: string }, target: { width: number; height: number }) => {
        requests.push({ id: ref.attachmentId, target })
        return version
          ? await version(target)
          : { width: target.width, height: target.height, mediaType: 'image/webp', data: VERSION }
      },
    } as unknown as AttachmentImageReader
    return { reader, reads, requests }
  }

  it('sends a wide image as stored while the request carries twenty images or fewer', async () => {
    const request = options({ messages: [...history(MANY_IMAGE_THRESHOLD - 1), ...wideToolResult()] }) as unknown as GenerateOptions
    expect(requestImageEdgeLimit(request)).toBe(MAX_IMAGE_EDGE)

    const { reader, reads, requests } = recordingReader()
    const images = await resolveRequestImages(request, reader)
    expect(requests).toEqual([])
    expect(reads).toContain('wide')
    expect(images.get('wide')).toEqual({ kind: 'inline', mediaType: 'image/png', data: Buffer.from(STORED).toString('base64') })
  })

  it('downscales only the images over 2000 px once the request carries more than twenty', async () => {
    const request = options({ messages: [...history(MANY_IMAGE_THRESHOLD), ...wideToolResult()] }) as unknown as GenerateOptions
    expect(requestImageEdgeLimit(request)).toBe(MANY_IMAGE_EDGE)

    const { reader, reads, requests } = recordingReader()
    const images = await resolveRequestImages(request, reader)
    // Only the wide image is projected; the twenty small ones go out byte-for-byte
    // as stored, so their part of the cached prefix does not change.
    expect(requests).toEqual([{
      id: 'wide',
      target: {
        width: 2000,
        height: 876,
        maxPixels: Math.floor(2000 * 2000 * (1272 / 2904)),
        maxBytes: 3.5 * 1024 * 1024,
        maxImageBytes: 3.5 * 1024 * 1024,
        imageTargetBytes: 3.5 * 1024 * 1024,
      },
    }])
    expect(reads).toHaveLength(MANY_IMAGE_THRESHOLD)
    expect(reads).not.toContain('wide')
    expect(images.get('small-0')).toEqual({ kind: 'inline', mediaType: 'image/png', data: Buffer.from(STORED).toString('base64') })
    expect(images.get('wide')).toEqual({ kind: 'inline', mediaType: 'image/webp', data: Buffer.from(VERSION).toString('base64') })

    // The wire carries the downscaled bytes where the tool result put the image.
    const built = buildClaudeRequestBody(request, images)
    const last = messagesOf(built).at(-1)!.content.find((block) => block.type === 'tool_result')!
    expect(last.content).toEqual([
      { type: 'text', text: 'compare' },
      { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: Buffer.from(VERSION).toString('base64') } },
    ])
  })

  it('counts every image block, including a repeated attachment and images nested in tool results', () => {
    const repeated = Array.from({ length: MANY_IMAGE_THRESHOLD }, () => shot('same', 10, 10))
    const atLimit = options({ messages: [{ role: 'user', source: { kind: 'user' }, content: repeated }] }) as unknown as GenerateOptions
    expect(requestImageEdgeLimit(atLimit)).toBe(MAX_IMAGE_EDGE)
    const overLimit = options({ messages: [{ role: 'user', source: { kind: 'user' }, content: repeated }, ...wideToolResult()] }) as unknown as GenerateOptions
    expect(requestImageEdgeLimit(overLimit)).toBe(MANY_IMAGE_EDGE)
  })

  it('caps a lone image at the 8000 px ceiling the wire applies to every request', async () => {
    const request = options({ messages: [{ role: 'user', source: { kind: 'user' }, content: [shot('tall', 4000, 8192)] }] }) as unknown as GenerateOptions
    const { reader, requests } = recordingReader()
    await resolveRequestImages(request, reader)
    expect(requests).toEqual([{
      id: 'tall',
      target: {
        width: 3906,
        height: 8000,
        maxPixels: 31250000,
        maxBytes: 3.5 * 1024 * 1024,
        maxImageBytes: 3.5 * 1024 * 1024,
        imageTargetBytes: 3.5 * 1024 * 1024,
      },
    }])
  })

  it('keeps the aspect ratio by the long edge and leaves a reference without dimensions alone', () => {
    expect(requestImageEdgeTarget({ width: 1200, height: 3000 } as never, MANY_IMAGE_EDGE))
      .toEqual({
        width: 800,
        height: 2000,
        maxPixels: 1600000,
        maxBytes: 3.5 * 1024 * 1024,
        maxImageBytes: 3.5 * 1024 * 1024,
        imageTargetBytes: 3.5 * 1024 * 1024,
      })
    expect(requestImageEdgeTarget({ width: 2000, height: 2000 } as never, MANY_IMAGE_EDGE)).toBeUndefined()
    expect(requestImageEdgeTarget({ attachmentId: 'legacy' } as never, MANY_IMAGE_EDGE)).toBeUndefined()
  })

  it.each([[2904, 1272], [1200, 3000], [8192, 3], [3, 8192]])('supports legacy pixel-budget stores for %i x %i images', async (width, height) => {
    const request = options({ messages: [...history(MANY_IMAGE_THRESHOLD), { role: 'user', source: { kind: 'user' }, content: [shot('legacy', width, height)] }] }) as unknown as GenerateOptions
    const reader = {
      readImage: async (ref: unknown) => ({ ref, data: STORED }),
      readImageRequest: async (ref: { width: number; height: number }, policy: { maxPixels: number }) => {
        expect(Number.isSafeInteger(policy.maxPixels)).toBe(true)
        // Projection from dsh-v0.1.2-alpha.5 request-projection.ts. Deliberately
        // ignores width/height on the policy, as that generation does.
        const landscape = ref.width >= ref.height
        const long = Math.max(ref.width, ref.height)
        const short = Math.min(ref.width, ref.height)
        let projectedLong = Math.max(1, Math.floor(long * Math.min(1, Math.sqrt(policy.maxPixels / (long * short)))))
        let projectedShort = Math.max(1, Math.round(projectedLong * short / long))
        while (projectedLong * projectedShort > policy.maxPixels && projectedLong > 1) {
          projectedLong -= 1
          projectedShort = Math.max(1, Math.round(projectedLong * short / long))
        }
        expect(projectedLong).toBeLessThanOrEqual(MANY_IMAGE_EDGE)
        return { width: landscape ? projectedLong : projectedShort, height: landscape ? projectedShort : projectedLong, mediaType: 'image/webp', data: VERSION }
      },
    } as unknown as AttachmentImageReader
    expect((await resolveRequestImages(request, reader)).get('legacy'))
      .toEqual({ kind: 'inline', mediaType: 'image/webp', data: Buffer.from(VERSION).toString('base64') })
  })

  it('turns the image into a visible placeholder instead of sending the original when no small version can be made', async () => {
    const request = options({ messages: [...history(MANY_IMAGE_THRESHOLD), ...wideToolResult()] }) as unknown as GenerateOptions

    // A backend that cannot derive request versions rejects the call.
    const unsupported = recordingReader(async () => { throw new Error('ATTACHMENT_PROJECTION_UNSUPPORTED') })
    const images = await resolveRequestImages(request, unsupported.reader)
    expect(images.get('wide')).toEqual({ kind: 'unavailable' })
    expect(unsupported.reads).not.toContain('wide')
    expect(JSON.stringify(buildClaudeRequestBody(request, images))).toContain('wide.png could not be read')

    const tooLarge = recordingReader(async () => ({ width: 2904, height: 1272, mediaType: 'image/png', data: VERSION }))
    expect((await resolveRequestImages(request, tooLarge.reader)).get('wide')).toEqual({ kind: 'unavailable' })
  })

  it('propagates cancellation from the downscale instead of degrading it to a placeholder', async () => {
    const request = options({ messages: [...history(MANY_IMAGE_THRESHOLD), ...wideToolResult()] }) as unknown as GenerateOptions
    const controller = new AbortController()
    const abort = new DOMException('stopped', 'AbortError')
    const { reader } = recordingReader(async () => {
      controller.abort(abort)
      throw abort
    })
    await expect(resolveRequestImages(request, reader, controller.signal)).rejects.toBe(abort)
  })
})

describe('Mid-conversation system messages', () => {
  const system = (text: string) => ({ role: 'system', content: [{ type: 'text', text }] })
  const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] })
  const assistant = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }] })
  function build(messages: unknown[], model = 'claude-opus-5-5', top?: string) {
    return buildClaudeRequestBody(options({ model, messages, ...(top === undefined ? {} : { system: top }) }) as unknown as GenerateOptions)
  }

  it('keeps a content-bearing system message between a user and an assistant', () => {
    const built = build([user('ask'), system('MID'), assistant('answer')], undefined, 'TOP LEVEL')
    const messages = messagesOf(built)
    expect(messages.map(message => message.role)).toEqual(['user', 'system', 'assistant', 'user'])
    expect(messages[1]?.content[0]?.text).toBe('MID')
    expect(systemBlocksOf(built).map(block => block.text)).toEqual([CLAUDE_CODE_IDENTITY_TEXT, 'TOP LEVEL'])
  })

  it('keeps a content-bearing system message that ends the request after a user', () => {
    const built = build([user('ask'), system('TRAILING')])
    expect(messagesOf(built).map(message => message.role)).toEqual(['user', 'system'])
    expect(String(systemBlocksOf(built).at(-1)?.text)).not.toContain('TRAILING')
  })

  it('folds the DSH loop leading system prompt instead of writing forbidden messages[0]', () => {
    const built = build([system('You are DSH.'), user('hello')])
    expect(messagesOf(built).map(message => message.role)).toEqual(['user'])
    expect(systemBlocksOf(built).map(block => block.text)).toEqual([CLAUDE_CODE_IDENTITY_TEXT, 'You are DSH.'])
  })

  it('keeps an illegal-slot system message in place as a reminder without rewriting the top-level system prefix', () => {
    const built = build([user('first'), system('MID'), user('second')])
    expect(messagesOf(built).map(message => message.role)).not.toContain('system')
    expect(String(systemBlocksOf(built).at(-1)?.text)).not.toContain('MID')
    expect(messagesOf(built)[0]!.content.map(block => block.text)).toEqual([
      'first',
      '<system-reminder>\nMID\n</system-reminder>',
      'second',
    ])
  })

  it('applies the same placement rule to an unknown current-model id', () => {
    const legal = build([user('ask'), system('MID'), assistant('answer')], 'claude-not-released-yet')
    expect(messagesOf(legal).map(message => message.role)).toEqual(['user', 'system', 'assistant', 'user'])
    const leading = build([system('LEADING'), user('ask')], 'claude-not-released-yet')
    expect(messagesOf(leading).map(message => message.role)).toEqual(['user'])
    expect(String(systemBlocksOf(leading).at(-1)?.text)).toContain('LEADING')
  })

  it('does not group consecutive system messages into a forbidden position and keeps them in place as reminders', () => {
    const built = build([user('ask'), system('FIRST'), system('SECOND'), assistant('answer')])
    expect(messagesOf(built).map(message => message.role)).not.toContain('system')
    const top = String(systemBlocksOf(built).at(-1)?.text)
    expect(top).not.toContain('FIRST')
    expect(top).not.toContain('SECOND')
    expect(messagesOf(built)[0]!.content.map(block => block.text)).toEqual([
      'ask',
      '<system-reminder>\nFIRST\n</system-reminder>',
      '<system-reminder>\nSECOND\n</system-reminder>',
    ])
  })

  it.each(['claude-sonnet-4-6', 'claude-sonnet-5'])('keeps mid-conversation system messages in place as reminders for unsupported %s', model => {
    const built = build([user('ask'), system('MID'), assistant('answer')], model)
    expect(messagesOf(built).map(message => message.role)).not.toContain('system')
    expect(String(systemBlocksOf(built).at(-1)?.text)).not.toContain('MID')
    expect(messagesOf(built)[0]!.content.map(block => block.text)).toEqual([
      'ask',
      '<system-reminder>\nMID\n</system-reminder>',
    ])
  })
})

describe('Per-image and per-request image budgets', () => {
  // TWO ceilings, enforced by TWO passes. The per-image one asks whether THIS
  // picture is acceptable to the endpoint; the per-request one asks whether
  // the conversation is still a reasonable size. A single budget cannot answer
  // both: one image can be over the per-image ceiling while the request as a
  // whole is small, and that request is refused however small it is.

  it('keeps the two ceilings apart', () => {
    expect(MAX_SINGLE_REQUEST_IMAGE_BYTES).toBe(5 * 1024 * 1024)
    expect(MAX_REQUEST_IMAGE_BYTES).toBe(8 * 1024 * 1024)
  })

  it('SCALES an image that is over the per-image ceiling rather than dropping it', async () => {
    const request = options({ messages: [{ role: 'user', source: { kind: 'user' }, content: [
      { type: 'image', attachment: { attachmentId: 'fat', mediaType: 'image/png', bytes: 9_000_000, width: 100, height: 100, name: 'fat.png' } },
    ] }] }) as unknown as GenerateOptions

    const requests: Array<{ id: string; target: unknown }> = []
    const reader = {
      readImage: async (ref: unknown) => ({ ref, data: new Uint8Array(9_000_000) }),
      readImageRequest: async (ref: { attachmentId: string }, target: { width: number; height: number; maxBytes: number }) => {
        requests.push({ id: ref.attachmentId, target })
        return { width: target.width, height: target.height, mediaType: 'image/webp', data: new Uint8Array(1024) }
      },
    } as unknown as AttachmentImageReader

    const images = await resolveRequestImages(request, reader)

    // The stored image fits the EDGE limit, so it is read as stored — and its
    // bytes are over the per-image ceiling, so the SAME scaling path is asked
    // again with a byte target and the source dimensions.
    expect(requests).toEqual([{
      id: 'fat',
      target: {
        width: 100,
        height: 100,
        maxBytes: 3.5 * 1024 * 1024,
        maxImageBytes: 3.5 * 1024 * 1024,
        imageTargetBytes: 3.5 * 1024 * 1024,
      },
    }])
    expect(images.get('fat')).toEqual({ kind: 'inline', mediaType: 'image/webp', data: Buffer.from(new Uint8Array(1024)).toString('base64') })
  })

  it('degrades VISIBLY when no version of an over-budget image fits', async () => {
    const request = options({ messages: [{ role: 'user', source: { kind: 'user' }, content: [
      { type: 'image', attachment: { attachmentId: 'fat', mediaType: 'image/png', bytes: 9_000_000, width: 100, height: 100, name: 'fat.png' } },
    ] }] }) as unknown as GenerateOptions

    const reader = {
      readImage: async (ref: unknown) => ({ ref, data: new Uint8Array(9_000_000) }),
      readImageRequest: async () => ({ width: 100, height: 100, mediaType: 'image/webp', data: new Uint8Array(9_000_000) }),
    } as unknown as AttachmentImageReader

    const images = await resolveRequestImages(request, reader)
    // A distinct failure from 'unavailable': the bytes WERE read.
    expect(images.get('fat')).toEqual({ kind: 'oversized' })

    const built = buildClaudeRequestBody(request, images)
    const block = messagesOf(built)[0]!.content[0]!
    expect(block.type).toBe('text')
    expect(String(block.text)).toContain('fat.png is larger than the per-image limit')
  })

  it('degrades an INLINE payload over the per-image ceiling visibly', () => {
    // An inline payload has no stored image behind it, so there is no request
    // version to derive: it degrades rather than being sent and refused.
    const built = buildClaudeRequestBody(options({ messages: [{ role: 'user', source: { kind: 'user' }, content: [
      { type: 'image', mimeType: 'image/png', data: 'A'.repeat(MAX_SINGLE_REQUEST_IMAGE_BYTES + 4) },
    ] }] }) as unknown as GenerateOptions)

    const block = messagesOf(built)[0]!.content[0]!
    expect(block.type).toBe('text')
    expect(String(block.text)).toContain('larger than the per-image limit')
  })

  it('measures the REQUEST budget against the resolved payload, not the stored estimate', () => {
    // Measure the resolved payload, not the stored estimate: the estimate can exceed the request ceiling
    // for an image that is actually tiny.
    const messages = [{ role: 'user' as const, source: { kind: 'user' }, content: [
      { type: 'image' as const, attachment: { attachmentId: 'huge', mediaType: 'image/png', bytes: 9_000_000 } },
    ] }]
    const request = options({ messages }) as unknown as GenerateOptions

    // Without a resolution the only number available is the estimate, and it
    // is over the ceiling.
    expect(offloadOldestRequestImages(request)).not.toBe(request)

    const resolved: ResolvedRequestImages = new Map([
      ['huge', { kind: 'inline', mediaType: 'image/png', data: 'AAAA' }],
    ])
    expect(offloadOldestRequestImages(request, resolved)).toBe(request)
  })

  it('does not count an image that resolved to a placeholder against the request budget', () => {
    const request = options({ messages: [{ role: 'user', source: { kind: 'user' }, content: [
      { type: 'image', attachment: { attachmentId: 'gone', mediaType: 'image/png', bytes: 9_000_000 } },
    ] }] }) as unknown as GenerateOptions

    const resolved: ResolvedRequestImages = new Map([
      ['gone', { kind: 'unavailable' }],
      ['fat', { kind: 'oversized' }],
    ])
    expect(offloadOldestRequestImages(request, resolved)).toBe(request)
  })
})
describe('SSE state machine', () => {
  it('parses the line-oriented event/data pair form and ignores unknown events', () => {
    const state = createStreamState()
    expect(feed(['event: ping', 'data: {"type":"ping"}'], state)).toEqual([])
    expect(feed([': keep-alive', '', 'data: {"type":"future_thing","payload":1}'], state)).toEqual([])
    expect(state.finished).toBe(false)
    expect(state.hasContent).toBe(false)
    expect(feed(['data: {not json'], state)).toEqual([])
    expect(feed(['event: content_block_stop'], state)).toEqual([])
  })

  it('emits text, reasoning, tool-call and usage chunks for a full stream', () => {
    const lines = [
      ...eventLines(messageStart()),
      ...eventLines({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      ...eventLines({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } }),
      ...eventLines({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } }),
      ...eventLines({ type: 'content_block_stop', index: 0 }),
      ...eventLines({ type: 'content_block_start', index: 1, content_block: { type: 'thinking', thinking: '' } }),
      ...eventLines({ type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: 'weighing' } }),
      ...eventLines({ type: 'content_block_delta', index: 1, delta: { type: 'signature_delta', signature: 'sig-1' } }),
      ...eventLines({ type: 'content_block_stop', index: 1 }),
      ...eventLines({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_02', name: 'Read', input: {} } }),
      ...eventLines({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"file_' } }),
      ...eventLines({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: 'path":"a"}' } }),
      ...eventLines({ type: 'content_block_stop', index: 2 }),
      ...eventLines({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 42 } }),
      ...eventLines({ type: 'message_stop' }),
    ]
    const state = createStreamState()
    const chunks = feed(lines, state)
    assertStreamComplete(state)

    const text = chunks.filter((chunk) => chunk.type === 'text-delta')
    expect(text).toEqual([
      { type: 'text-delta', index: 0, text: 'Hel' },
      { type: 'text-delta', index: 0, text: 'lo' },
    ])
    const reasoning = chunks.filter((chunk) => chunk.type === 'reasoning-delta')
    expect(reasoning).toEqual([{ type: 'reasoning-delta', index: 1, text: 'weighing' }])
    expect(chunks.filter((chunk) => chunk.type === 'block-start')).toEqual([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'block-start', index: 1, blockType: 'reasoning' },
      { type: 'block-start', index: 2, blockType: 'tool-call' },
    ])

    const usage = chunks.find((chunk) => chunk.type === 'usage')
    expect(usage).toEqual({
      type: 'usage',
      usage: { inputTokens: 12, outputTokens: 42, cacheReadTokens: 4, cacheWriteTokens: 3, reasoningTokens: 2 },
    })
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    expect(finish !== undefined && finish.type === 'finish' ? finish.reason : undefined).toEqual({ kind: 'tool-calls' })

    expect(closeStream(state)).toEqual([])
  })

  it('streams thinking as it arrives, so DSH\'s first-token clock (TPS, TTFT) starts when thinking starts', () => {
    // THE REPORTED TPS BUG. DSH divides usage.outputTokens - which counts every
    // thinking token - by (completion - first non-empty delta). Holding the text
    // until content_block_stop started that clock after the thinking was done.
    const state = createStreamState()
    const opened = feed([
      ...eventLines(messageStart()),
      ...eventLines({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
    ], state)
    expect(opened).toEqual([{ type: 'block-start', index: 0, blockType: 'reasoning' }])

    expect(feed(eventLines({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'first ' } }), state))
      .toEqual([{ type: 'reasoning-delta', index: 0, text: 'first ' }])
    expect(feed(eventLines({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'second' } }), state))
      .toEqual([{ type: 'reasoning-delta', index: 0, text: 'second' }])
    expect(feed(eventLines({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-9' } }), state))
      .toEqual([])

    // The close repeats nothing: it ends the block with the full text, and the
    // replay entry still carries the signature that arrived last.
    expect(feed(eventLines({ type: 'content_block_stop', index: 0 }), state)).toEqual([
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'first second' } },
    ])
    const terminal = closeStream(state).find((chunk) => chunk.type === 'finish')
    if (terminal === undefined || terminal.type !== 'finish') throw new Error('no finish chunk')
    expect(terminal.replayState).toEqual({
      response: { provider: PROVIDER_ID },
      blocks: [{ type: 'thinking', thinking: 'first second', signature: 'sig-9' }],
    })
  })

  it('reports the server\'s thinking_tokens over the summary-text estimate, never above outputTokens', () => {
    // Claude 4+ returns SUMMARIZED thinking, so chars/4 of the returned text
    // understates the reasoning the model actually billed.
    const reported = createStreamState()
    const chunks = feed([
      ...eventLines(messageStart()),
      ...eventLines({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
      ...eventLines({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'short summary' } }),
      ...eventLines({ type: 'content_block_stop', index: 0 }),
      ...eventLines({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 900, output_tokens_details: { thinking_tokens: 750 } } }),
      ...eventLines({ type: 'message_stop' }),
    ], reported)
    expect(chunks.find((chunk) => chunk.type === 'usage')).toMatchObject({ usage: { outputTokens: 900, reasoningTokens: 750 } })

    // DSH drops a usage record whose reasoning count exceeds its output count.
    const capped = createStreamState()
    const cappedChunks = feed([
      ...eventLines({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10, output_tokens_details: { thinking_tokens: 50 } } }),
      ...eventLines({ type: 'message_stop' }),
    ], capped)
    expect(cappedChunks.find((chunk) => chunk.type === 'usage')).toMatchObject({ usage: { outputTokens: 10, reasoningTokens: 10 } })
  })

  it('reports a refusal as a failure, even beside a tool_use, so the refused turn runs nothing', () => {
    const finishOf = (lines: string[]) => {
      const chunk = feed(lines, createStreamState()).find((entry) => entry.type === 'finish')
      if (chunk === undefined || chunk.type !== 'finish') throw new Error('no finish chunk')
      return chunk.reason
    }
    const refused = finishOf([
      ...eventLines({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_x', name: 'Bash', input: { command: 'x' } } }),
      ...eventLines({ type: 'content_block_stop', index: 0 }),
      ...eventLines({ type: 'message_delta', delta: { stop_reason: 'refusal', stop_details: { explanation: 'declined: cyber' } }, usage: { output_tokens: 3 } }),
      ...eventLines({ type: 'message_stop' }),
    ])
    expect(refused).toEqual({ kind: 'error', failure: { message: 'declined: cyber', code: 'PROVIDER_ERROR' } })

    // Documented as "treat the response as truncated", so not a clean stop.
    expect(finishOf([
      ...eventLines({ type: 'message_delta', delta: { stop_reason: 'model_context_window_exceeded' }, usage: { output_tokens: 3 } }),
      ...eventLines({ type: 'message_stop' }),
    ])).toEqual({ kind: 'max-tokens' })
  })

  it('opens a redacted_thinking block at its start and never streams its payload as text', () => {
    const state = createStreamState()
    const opened = feed(eventLines({ type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data: 'BLOB' } }), state)
    expect(opened).toEqual([{ type: 'block-start', index: 0, blockType: 'reasoning' }])
    expect(feed(eventLines({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'leak?' } }), state)).toEqual([])
  })

  it('concatenates input_json_delta fragments and parses them ONCE, at content_block_stop', () => {
    const state = createStreamState()
    const opening = feed([
      ...eventLines({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_03', name: 'Write', input: {} } }),
      ...eventLines({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"file_' } }),
      ...eventLines({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: 'path":"a",' } }),
    ], state)
    expect(opening.filter((chunk) => chunk.type === 'block-end')).toEqual([])
    // The first delta is the (empty) seed from content_block_start, so a stream
    // whose input is complete at the start block is not mistaken for one whose
    // fragments are empty.
    expect(opening.filter((chunk) => chunk.type === 'tool-call-delta')).toEqual([
      { type: 'tool-call-delta', index: 0, id: 'toolu_03', name: 'Write', argumentsDelta: '' },
      { type: 'tool-call-delta', index: 0, id: 'toolu_03', name: 'Write', argumentsDelta: '{"file_' },
      { type: 'tool-call-delta', index: 0, id: 'toolu_03', name: 'Write', argumentsDelta: 'path":"a",' },
    ])
    const closing = feed([
      ...eventLines({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"content":"hi"}' } }),
      ...eventLines({ type: 'content_block_stop', index: 0 }),
    ], state)
    expect(closing).toEqual([
      { type: 'tool-call-delta', index: 0, id: 'toolu_03', name: 'Write', argumentsDelta: '"content":"hi"}' },
      {
        type: 'block-end',
        index: 0,
        // The fragments are concatenated and parsed ONCE, here, into one object;
        // the caller still receives the RAW concatenated text.
        block: { type: 'tool-call', id: 'toolu_03', name: 'Write', arguments: '{"file_path":"a","content":"hi"}' },
      },
    ])
  })

  it('carries unparseable tool arguments through as raw text instead of killing the stream', () => {
    const state = createStreamState()
    const chunks = feed([
      ...eventLines({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_04', name: 'Read', input: {} } }),
      ...eventLines({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"file_path":' } }),
      ...eventLines({ type: 'content_block_stop', index: 0 }),
      ...eventLines({ type: 'message_stop' }),
    ], state)
    const block = chunks.find((chunk) => chunk.type === 'block-end')
    expect(block !== undefined && block.type === 'block-end' ? block.block : undefined).toEqual({
      type: 'tool-call',
      id: 'toolu_04',
      name: 'Read',
      arguments: '{"file_path":',
    })
  })

  it('seeds the accumulated input from content_block_start, so a non-fragment stream still assembles', () => {
    const state = createStreamState()
    const chunks = feed([
      ...eventLines({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_05', name: 'Glob', input: { pattern: '**/*.ts' } } }),
      ...eventLines({ type: 'content_block_stop', index: 0 }),
    ], state)
    const block = chunks.find((chunk) => chunk.type === 'block-end')
    expect(block !== undefined && block.type === 'block-end' ? block.block : undefined).toEqual({
      type: 'tool-call',
      id: 'toolu_05',
      name: 'Glob',
      arguments: '{"pattern":"**/*.ts"}',
    })
  })

  it('emits a redacted_thinking block as an empty reasoning block and replays its payload', () => {
    const state = createStreamState()
    const chunks = feed([
      ...eventLines({ type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data: 'BLOB' } }),
      ...eventLines({ type: 'content_block_stop', index: 0 }),
    ], state)
    expect(chunks.filter((chunk) => chunk.type === 'block-end')).toEqual([
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: '' } },
    ])
    const finish = closeStream(state)
    const terminal = finish.find((chunk) => chunk.type === 'finish')
    if (terminal === undefined || terminal.type !== 'finish') throw new Error('no finish chunk')
    expect(terminal.replayState).toEqual({
      response: { provider: PROVIDER_ID },
      blocks: [{ type: 'redacted_thinking', data: 'BLOB' }],
    })
  })

  it('THROWS on an error event and on a stream that never reached message_stop', () => {
    const errored = createStreamState()
    expect(() => feed([
      ...eventLines(messageStart()),
      ...eventLines({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }),
    ], errored)).toThrow(/Overloaded/)
    // The wire error is kept for the adapter, which alone knows whether output
    // has started and so whether the failure is still safe to retry.
    expect(errored.streamError).toEqual({ type: 'overloaded_error', message: 'Overloaded' })

    const truncated = createStreamState()
    feed([
      ...eventLines(messageStart()),
      ...eventLines({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      ...eventLines({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'half an ans' } }),
    ], truncated)
    const flushed = closeStream(truncated)
    expect(flushed.filter((chunk) => chunk.type === 'block-end')).toEqual([
      { type: 'block-end', index: 0, block: { type: 'text', text: 'half an ans' } },
    ])
    expect(() => assertStreamComplete(truncated)).toThrow(/terminal event/)
    expect(() => assertStreamComplete(createStreamState())).toThrow(/terminal event/)
  })

  it('maps an output-only stop to max-tokens and a plain stop to stop', () => {
    const state = createStreamState()
    const chunks = feed([
      ...eventLines(messageStart()),
      ...eventLines({ type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 9 } }),
      ...eventLines({ type: 'message_stop' }),
    ], state)
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    expect(finish !== undefined && finish.type === 'finish' ? finish.reason : undefined).toEqual({ kind: 'max-tokens' })

    const stopped = createStreamState()
    const plain = feed([
      ...eventLines(messageStart()),
      ...eventLines({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } }),
      ...eventLines({ type: 'message_stop' }),
    ], stopped)
    const plainFinish = plain.find((chunk) => chunk.type === 'finish')
    expect(plainFinish !== undefined && plainFinish.type === 'finish' ? plainFinish.reason : undefined).toEqual({ kind: 'stop' })
  })
})

describe('The finish chunk survives DSH\'s lossless-JSON check', () => {
  /**
   * Restates the harness's lossless-JSON stream rule: `undefined`, `-0`, and non-finite numbers fail the whole turn.
   */
  function losslessJsonReason(value: unknown): string | undefined {
    const ancestors = new Set<object>()
    const walk = (current: unknown, path: string): string | undefined => {
      if (current === null) return undefined
      switch (typeof current) {
        case 'string':
        case 'boolean':
          return undefined
        case 'number':
          if (!Number.isFinite(current)) return `${path}: ${String(current)} is not a finite JSON number`
          if (Object.is(current, -0)) return `${path}: negative zero is not preserved by a JSON round trip`
          return undefined
        case 'object':
          break
        default:
          return `${path}: ${typeof current} is not a JSON value`
      }
      const object = current as object
      if (ancestors.has(object)) return `${path}: circular reference`
      ancestors.add(object)
      if (Array.isArray(object)) {
        // A hole and an explicit undefined both fail; JSON has no notion of one.
        for (let index = 0; index < object.length; index += 1) {
          if (!Object.prototype.hasOwnProperty.call(object, index)) return `${path}[${index}]: array hole`
          const reason = walk(object[index], `${path}[${index}]`)
          if (reason !== undefined) return reason
        }
        ancestors.delete(object)
        return undefined
      }
      for (const key of Object.keys(object)) {
        const reason = walk((object as Record<string, unknown>)[key], `${path}.${key}`)
        if (reason !== undefined) return reason
      }
      ancestors.delete(object)
      return undefined
    }
    return walk(value, 'finish')
  }

  function finishOf(lines: readonly string[]): Record<string, unknown> {
    const state = createStreamState()
    const chunks = [...feed(lines, state), ...closeStream(state)]
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    if (finish === undefined || finish.type !== 'finish') throw new Error('no finish chunk')
    return finish as unknown as Record<string, unknown>
  }

  /** Replay block entries, read after narrowing `finish` because `ReplayEnvelope.blocks` is optional. */
  function replayBlocksOf(finish: Record<string, unknown>): unknown[] {
    const state = finish.replayState as { blocks?: readonly unknown[] } | undefined
    return [...(state?.blocks ?? [])]
  }

  /**
   * A stream covering every replay-slot kind, deliberately without `message_stop` so the test can mutate state before closing.
   */
  const everyBlockKind = (toolInput: string): string[] => [
    ...eventLines(messageStart()),
    ...eventLines({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    ...eventLines({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'an answer' } }),
    ...eventLines({ type: 'content_block_stop', index: 0 }),
    ...eventLines({ type: 'content_block_start', index: 1, content_block: { type: 'thinking', thinking: '' } }),
    ...eventLines({ type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: 'weighing' } }),
    ...eventLines({ type: 'content_block_delta', index: 1, delta: { type: 'signature_delta', signature: 'sig-1' } }),
    ...eventLines({ type: 'content_block_stop', index: 1 }),
    ...eventLines({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_01', name: 'Read', input: {} } }),
    ...eventLines({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: toolInput } }),
    ...eventLines({ type: 'content_block_stop', index: 2 }),
    ...eventLines({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 42 } }),
  ]

  it('emits a finish chunk that is lossless JSON for every block kind', () => {
    // Text and tool-call branches must reserve their replay slot with `null`; an undefined slot is not lossless JSON
    // and fails the caller's whole turn.
    const finish = finishOf(everyBlockKind('{"file_path":"a"}'))
    expect(losslessJsonReason(finish)).toBeUndefined()
    expect(finish.replayState).toEqual({
      response: { provider: PROVIDER_ID },
      // Index-aligned with the emitted blocks, in the order they opened.
      blocks: [
        null, // text: no verbatim wire block to replay
        { type: 'thinking', thinking: 'weighing', signature: 'sig-1' },
        { type: 'tool_use', id: 'toolu_01', name: 'Read', input: { file_path: 'a' } },
      ],
    })
  })

  it('reserves a replay slot with null, never undefined', () => {
    // Asserted on the state as well as the chunk, because the slot is reserved
    // at content_block_start - long before closeStream runs the guard.
    const state = createStreamState()
    feed([
      ...eventLines(messageStart()),
      ...eventLines({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      ...eventLines({ type: 'content_block_stop', index: 0 }),
      ...eventLines({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_02', name: 'Read', input: {} } }),
    ], state)
    expect(Object.keys(state.replayBlocks).length).toBe(2)
    expect(state.replayBlocks[0]).toBeNull()
    expect(state.replayBlocks[1]).toBeNull()
    for (const slot of state.replayBlocks) expect(slot === undefined).toBe(false)
  })

  it('turns a tool call with no arguments and an unparseable one into a JSON-safe empty input', () => {
    // `safeJsonParse` returns undefined for a missing or malformed fragment; writing that into `input` would put
    // an invalid value on the wire.
    for (const raw of ['', '{not json', '{"a":1,"b":']) {
      const finish = finishOf(everyBlockKind(raw))
      expect(losslessJsonReason(finish)).toBeUndefined()
      expect(replayBlocksOf(finish)[2]).toEqual({ type: 'tool_use', id: 'toolu_01', name: 'Read', input: {} })
    }
  })

  it('keeps a parsed tool input that JSON.parse accepts but a JSON round trip does not preserve', () => {
    // JSON.parse accepts -0 and out-of-range literals, so normalize them before emitting; otherwise the chunk
    // is not lossless JSON and the harness rejects it.
    const finish = finishOf(everyBlockKind('{"neg":-0,"big":1e999,"ok":1}'))
    expect(losslessJsonReason(finish)).toBeUndefined()
    const blocks = replayBlocksOf(finish)
    expect(blocks[2]).toEqual({ type: 'tool_use', id: 'toolu_01', name: 'Read', input: { neg: 0, ok: 1 } })
    // `-0` is normalized, not merely tolerated: it must read back as +0.
    const input = (blocks[2] as { input: Record<string, number> }).input
    expect(Object.is(input.neg, -0)).toBe(false)
    expect(input.neg).toBe(0)
  })

  it('still replays a signed thinking block verbatim, and reads a null slot as "nothing to replay"', () => {
    // The guard must not cost replay fidelity: this is the property the tool
    // loop depends on, and a null slot must read back exactly as undefined did.
    // Exercised through buildClaudeRequestBody (the real read path), because a
    // null that leaked into the wire body would be a 400.
    const blocks = [
      { type: 'text', text: 'an answer' },
      { type: 'reasoning', text: 'weighing' },
      { type: 'tool-call', id: 'toolu_01', name: 'Read', arguments: '{"file_path":"a"}' },
    ]
    const finish = finishOf(everyBlockKind('{"file_path":"a"}'))
    const assistant = createAssistantMessage({
      content: blocks as HarnessContentBlock[],
      source: { provider: PROVIDER_ID, model: 'claude-sonnet-4-6', replayState: finish.replayState },
    })
    const body = buildClaudeRequestBody(options({
      model: 'claude-sonnet-4-6',
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] },
        assistant,
        // The call the assistant turn just made, answered: a signed thinking
        // block is only replayed on a legal turn, and an unanswered call is not.
        { role: 'user', source: { kind: 'tool', callId: 'toolu_01' }, content: [
          { type: 'tool-result', toolCallId: 'toolu_01', content: [{ type: 'text', text: 'file' }] },
        ] },
      ],
    }) as unknown as GenerateOptions)
    const messages = messagesOf(body)
    // The signed thinking block comes back byte-for-byte, in the position its
    // replay slot occupies (DSH index 1, after the text block)...
    expect(messages[1]!.content[1]).toEqual({ type: 'thinking', thinking: 'weighing', signature: 'sig-1' })
    // ...the text block whose slot is null is rebuilt from the DSH block, with
    // no null leaking into the request...
    expect(messages[1]!.content[0]).toEqual({ type: 'text', text: 'an answer' })
    // ...and the tool call is rebuilt from its DSH block with its parsed input.
    expect(messages[1]!.content[2]).toEqual({ type: 'tool_use', id: 'toolu_01', name: 'Read', input: { file_path: 'a' } })
    expect(JSON.stringify(messages[1])).not.toContain('null')
  })

  it('does not let a future uninitialized slot cost the caller the whole turn', () => {
    // The guard's reason to exist: a block type added later that forgets to
    // reserve its slot degrades to a dropped replay entry, not a failed turn.
    const state = createStreamState()
    feed(everyBlockKind('{"file_path":"a"}'), state)
    // Simulate the future mistake BEFORE the terminal chunk is built: a slot
    // exactly where a producer forgot to write one (and a non-finite number,
    // which is the other shape a JSON round trip does not preserve).
    state.replayBlocks[2] = undefined as never
    const finish = closeStream(state).find((chunk) => chunk.type === 'finish')
    if (finish === undefined || finish.type !== 'finish') throw new Error('no finish chunk')
    expect(losslessJsonReason(finish)).toBeUndefined()
    const blocks = replayBlocksOf(finish)
    expect(blocks[2]).toBeNull()
    // The other entries keep their content.
    expect(blocks[1]).toEqual({ type: 'thinking', thinking: 'weighing', signature: 'sig-1' })
  })

  it('densifies a real forgotten slot, not just an explicitly undefined one', () => {
    // A missing slot is a HOLE, not explicit `undefined`; `Array.prototype.map` skips holes and leaves a sparse array the harness rejects.
    // The guard must materialize every index so JSON round trips stay aligned.
    const state = createStreamState()
    feed([
      ...eventLines(messageStart()),
      ...eventLines({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      ...eventLines({ type: 'content_block_stop', index: 0 }),
    ], state)
    // A block that opened at index 1 and never reserved its replay slot: a hole.
    state.replayBlocks[2] = null
    expect(Object.prototype.hasOwnProperty.call(state.replayBlocks, 1)).toBe(false)

    const finish = closeStream(state).find((chunk) => chunk.type === 'finish')
    if (finish === undefined || finish.type !== 'finish') throw new Error('no finish chunk')
    expect(losslessJsonReason(finish)).toBeUndefined()
    const blocks = replayBlocksOf(finish)
    // Every index is OWN, so a JSON round trip keeps the positions aligned with
    // the emitted blocks instead of collapsing them.
    for (let index = 0; index < blocks.length; index += 1) {
      expect(Object.prototype.hasOwnProperty.call(blocks, index)).toBe(true)
    }
    expect(finish.replayState).toEqual({
      response: { provider: PROVIDER_ID },
      blocks: [null, null, null],
    })
  })

  it('is idempotent: message_stop already emitted the terminal chunk', () => {
    // Pinned because the tests above rely on it: a real stream ends with
    // message_stop, and the adapter's own closing call must not add a second
    // finish (or a second replay envelope the harness would reject).
    const state = createStreamState()
    const chunks = feed([
      ...eventLines(messageStart()),
      ...eventLines({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      ...eventLines({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } }),
      ...eventLines({ type: 'content_block_stop', index: 0 }),
      ...eventLines({ type: 'message_stop' }),
    ], state)
    expect(chunks.filter((chunk) => chunk.type === 'finish')).toHaveLength(1)
    expect(closeStream(state)).toEqual([])
  })
})

describe('Usage mapping', () => {
  it('keeps the cache counters separate from inputTokens, because the three are disjoint', () => {
    const state = createStreamState()
    const chunks = feed([
      ...eventLines(messageStart()),
      ...eventLines({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 42 } }),
      ...eventLines({ type: 'message_stop' }),
    ], state)
    const usage = chunks.find((chunk) => chunk.type === 'usage')
    if (usage === undefined || usage.type !== 'usage') throw new Error('no usage chunk')
    expect(usage.usage).toEqual({
      inputTokens: 12,
      outputTokens: 42,
      cacheReadTokens: 4,
      cacheWriteTokens: 3,
    })
    // The wire reports no reasoning split and this stream produced no thinking
    // text, so the field is absent rather than present-and-zero.
    expect(usage.usage.reasoningTokens).toBeUndefined()
    // The arithmetic this test exists for: inputTokens EXCLUDES cache reads and
    // writes, so billed input is the SUM of the three and not inputTokens alone.
    const billedInput = usage.usage.inputTokens + (usage.usage.cacheReadTokens ?? 0) + (usage.usage.cacheWriteTokens ?? 0)
    expect(billedInput).toBe(19)
    expect(usage.usage.inputTokens).toBe(12)
    expect(usage.usage.inputTokens).not.toBe(billedInput)
    expect(usage.usage.outputTokens).toBe(42)
  })

  it('reports the cache counters on the Opus 5.5 path — the request that asks for caching, and the answer that confirms it', () => {
    // The whole user-visible bug in one test: the REQUEST must ask for caching
    // (breakpoints) and the RESPONSE must then be able to report the counters.
    // Either half missing reads as "no cache hits at all" in the UI.
    const built = buildClaudeRequestBody(options({ model: 'claude-opus-5-5' }) as unknown as GenerateOptions)
    expect(countClaudeCacheBreakpoints(built)).toBeGreaterThan(0)

    const chunks = feed([
      ...eventLines(messageStart({
        input_tokens: 900,
        cache_creation_input_tokens: 12_000,
        cache_read_input_tokens: 40_000,
        output_tokens: 5,
      })),
      ...eventLines({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 30 } }),
      ...eventLines({ type: 'message_stop' }),
    ], createStreamState())
    const usage = chunks.find((chunk) => chunk.type === 'usage')
    if (usage === undefined || usage.type !== 'usage') throw new Error('no usage chunk')
    expect(usage.usage.cacheReadTokens).toBe(40_000)
    expect(usage.usage.cacheWriteTokens).toBe(12_000)
    expect(usage.usage.inputTokens).toBe(900)
  })

  it('omits the cache keys entirely when the stream reports none', () => {
    const state = createStreamState()
    const chunks = feed([
      ...eventLines(messageStart({ input_tokens: 5, output_tokens: 0 })),
      ...eventLines({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } }),
      ...eventLines({ type: 'message_stop' }),
    ], state)
    const usage = chunks.find((chunk) => chunk.type === 'usage')
    if (usage === undefined || usage.type !== 'usage') throw new Error('no usage chunk')
    expect(usage.usage).toEqual({ inputTokens: 5, outputTokens: 7 })
    expect('cacheReadTokens' in usage.usage).toBe(false)
    expect('cacheWriteTokens' in usage.usage).toBe(false)
  })

  it('treats message_delta output_tokens as CUMULATIVE rather than per-delta', () => {
    const state = createStreamState()
    const chunks = feed([
      ...eventLines(messageStart({ input_tokens: 5, output_tokens: 1 })),
      ...eventLines({ type: 'message_delta', delta: { stop_reason: null }, usage: { output_tokens: 10 } }),
      ...eventLines({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 25 } }),
      ...eventLines({ type: 'message_stop' }),
    ], state)
    const usage = chunks.find((chunk) => chunk.type === 'usage')
    if (usage === undefined || usage.type !== 'usage') throw new Error('no usage chunk')
    // Adding the two deltas would report 36; the last one is the total.
    expect(usage.usage.outputTokens).toBe(25)
  })

  it('emits no usage chunk at all when the stream stated none', () => {
    const state = createStreamState()
    const chunks = feed([
      ...eventLines({ type: 'message_start', message: { id: 'msg_x', usage: undefined } }),
      ...eventLines({ type: 'message_stop' }),
    ], state)
    expect(chunks.filter((chunk) => chunk.type === 'usage')).toEqual([])
  })
})

describe('The four modes as complete bodies', () => {
  /** One request shape, varied only by model and effort. */
  function requestFor(model: string, effort: string, catalog?: readonly ClaudeModelEntry[]): Record<string, unknown> {
    return buildClaudeRequestBody(options({
      model,
      reasoningEffort: effort as ReasoningEffortId,
      maxTokens: 8000,
      // A temperature is asked for every time, so the gating is visible in the
      // per-mode snapshots below rather than only in its own test.
      temperature: 0.3,
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }],
      tools: [{ name: 'bash', description: 'run', parameters: { $schema: 'x', type: 'object' } }],
    }) as unknown as GenerateOptions, undefined, catalog === undefined ? {} : { catalog })
  }

  it('mid-convo emits adaptive+block_binding, output_config, an inflated ceiling and no temperature', () => {
    const built = requestFor('claude-opus-5', 'medium')
    expect(claudeThinkingMode('claude-opus-5')).toBe('mid-convo')
    expect(built.max_tokens).toBe(8000 + 8192)
    expect(built.thinking).toEqual({
      type: 'adaptive',
      display: 'summarized',
      block_binding: { prefix_mismatch_behavior: 'drop_block' },
    })
    expect(built.output_config).toEqual({ effort: 'medium' })
    expect('temperature' in built).toBe(false)
    expect((built.tools as Array<Record<string, unknown>>)[0]).toEqual({
      name: 'Bash', description: 'run', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral', ttl: '5m' },
    })
  })

  it('adaptive emits the plain adaptive form with an effort-named output_config', () => {
    const built = requestFor('claude-sonnet-4-6', 'high')
    expect(claudeThinkingMode('claude-sonnet-4-6')).toBe('adaptive')
    // The ceiling still grows by the level's budget per the catalog rule: max_tokens is a ceiling,
    // and the model chooses how to spend it.
    expect(built.max_tokens).toBe(8000 + 16_384)
    expect(built.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(built.output_config).toEqual({ effort: 'high' })
    expect('temperature' in built).toBe(false)
  })

  it('budget emits enabled+budget_tokens and no output_config', () => {
    const built = requestFor('claude-haiku-4-5', 'medium')
    expect(claudeThinkingMode('claude-haiku-4-5')).toBe('budget')
    expect(built.max_tokens).toBe(8000 + 8192)
    expect(built.thinking).toEqual({ type: 'enabled', budget_tokens: 8192, display: 'summarized' })
    expect('output_config' in built).toBe(false)
    expect('temperature' in built).toBe(false)
  })

  it('none emits no thinking field, no output_config, an untouched ceiling and the temperature', () => {
    // A model that does not reason comes from an explicit table: an unknown id
    // inherits the current-model template, and every current model reasons.
    const built = requestFor('claude-plain-x', 'high', NON_THINKING_CATALOG)
    expect(claudeThinkingMode('claude-plain-x', NON_THINKING_CATALOG)).toBe('none')
    expect(built.max_tokens).toBe(8000)
    expect('thinking' in built).toBe(false)
    expect('output_config' in built).toBe(false)
    expect(built.temperature).toBe(0.3)
  })
})

describe('final max_tokens and caller ceilings', () => {
  const ask = (model: string, maxTokens: number) => ({
    provider: 'claude-subscription', model, reasoningEffort: 'high', maxTokens,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  }) as never

  it('does not widen a final max_tokens for a thinking budget', () => {
    const widened = buildClaudeRequestBody(ask('claude-haiku-4-5', 8_000), new Map())
    const final = buildClaudeRequestBody(ask('claude-haiku-4-5', 8_000), new Map(), { maxTokensFinal: true })
    expect(widened.max_tokens).toBeGreaterThan(8_000)
    expect(final.max_tokens).toBe(8_000)
    expect((final.thinking as { budget_tokens: number }).budget_tokens).toBeLessThan(8_000)
  })

  it('caps a caller max_tokens, thinking included, without raising it', () => {
    expect(buildClaudeRequestBody(ask('claude-haiku-4-5', 30_000), new Map(), { maxOutputLimit: 4_000 }).max_tokens).toBe(4_000)
    const unlimited = buildClaudeRequestBody(ask('claude-opus-5-5', 1_000), new Map()).max_tokens
    expect(buildClaudeRequestBody(ask('claude-opus-5-5', 1_000), new Map(), { maxOutputLimit: 50_000 }).max_tokens).toBe(unlimited)
  })
})


describe('claude 5.6 series wire shape and stream guards', () => {
  for (const id of ['claude-opus-5-6', 'claude-sonnet-5-6'] as const) {
    it(id + ': mid-convo thinking with prefix binding, managed effort and no fast/temp', () => {
      const b = body({ model: id, temperature: 0.4 }, { fastMode: true })
      const th = thinkingOf(b)
      expect(th).toMatchObject({ type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } })
      expect(b.output_config).toEqual({ effort: 'high' })
      expect(b.temperature).toBeUndefined()
      expect(b.speed).toBeUndefined()
      expect(claudeBodyBindsThinking(b)).toBe(true)

      expect(body({ model: id, reasoningEffort: 'high' }).output_config).toEqual({ effort: 'high' })
      expect(body({ model: id, reasoningEffort: 'low' }).output_config).toEqual({ effort: 'low' })
      expect(body({ model: id, reasoningEffort: 'medium' }).output_config).toEqual({ effort: 'medium' })

      const offBody = body({ model: id, reasoningEffort: 'none' })
      const off = thinkingOf(offBody)
      expect(off).toMatchObject({ type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } })
      expect(off?.type).not.toBe('disabled')
      expect(offBody.output_config).toEqual({ effort: 'high' })
    })
  }

  it('treats schema_enforcement_failed as an error even beside an unclosed tool_use block', () => {
    const state = createStreamState()
    const chunks = feed([
      ...eventLines({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_s', name: 'Bash', input: {} } }),
      ...eventLines({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"comm' } }),
      ...eventLines({ type: 'message_delta', delta: { stop_reason: 'schema_enforcement_failed' }, usage: { output_tokens: 9 } }),
      ...eventLines({ type: 'message_stop' }),
    ], state)
    const fin = chunks.find(c => c.type === 'finish') as { reason?: { kind?: string; failure?: { code?: string } } } | undefined
    expect(fin?.reason).toMatchObject({ kind: 'error', failure: { code: 'PROVIDER_ERROR' } })
    expect(() => assertStreamComplete(state)).not.toThrow()
  })

  it('ignores empty thinking_delta heartbeats from non-streamed 5.6 summaries without losing the late summary text', () => {
    const state = createStreamState()
    const chunks = feed([
      ...eventLines({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
      ...eventLines({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '' } }),
      ...eventLines({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '' } }),
      ...eventLines({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'summary at end' } }),
      ...eventLines({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } }),
      ...eventLines({ type: 'content_block_stop', index: 0 }),
      ...eventLines({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
      ...eventLines({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'ok' } }),
      ...eventLines({ type: 'content_block_stop', index: 1 }),
      ...eventLines({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } }),
      ...eventLines({ type: 'message_stop' }),
    ], state)
    const deltas = chunks.filter(c => c.type === 'reasoning-delta')
    expect(deltas).toHaveLength(1)
    expect(deltas[0]).toMatchObject({ text: 'summary at end' })
    const fin = chunks.find(c => c.type === 'finish') as { reason?: { kind?: string } } | undefined
    expect(fin?.reason?.kind).toBe('stop')
    expect(() => assertStreamComplete(state)).not.toThrow()
  })
})

describe('claude subscription turn-scoped clear_at messages', () => {
  const u = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] })
  const a = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }] })
  const notice = (kind: string, text = 'nudge text', extra: Record<string, unknown> = {}) => ({
    role: 'user', content: [{ type: 'text', text }], source: { kind, ...extra },
  })

  it('converts one-shot tool reminders with clear_at, text-only blocks, and no cache_control', () => {
    for (const kind of [
      'progress-updates-nudge', 'kimi-repeat-breaker', 'minimax-direct-call-reminder',
      'minimax-runaway-guard', 'deepseek-v41-flash-runaway', 'open-model-guard-notice',
    ]) {
      const b = body({ model: 'claude-opus-5-6', messages: [u('hi'), notice(kind), a('ok')], tools: [{ name: 'Bash', description: 'b', parameters: { type: 'object' } }] })
      const msgs = b.messages as Array<Record<string, unknown>>
      const found = msgs.find(m => m.clear_at !== undefined)
      expect(found, kind).toEqual({ role: 'system', content: [{ type: 'text', text: 'nudge text' }], clear_at: 'next_user_message' })
      expect(claudeBodyHasClearAt(b)).toBe(true)
    }
  })

  it('converts tool-argument recovery summaries without touching other shared-source notices', () => {
    const shared = (summary: string) => notice('dsh-chatgpt-subscription', 'recover', { summary })
    const rec = body({ model: 'claude-sonnet-5-6', messages: [u('hi'), shared('Runaway tool arguments: retry once with fresh minimal JSON.'), a('ok')] })
    expect((rec.messages as Array<Record<string, unknown>>).some(m => m.clear_at === 'next_user_message')).toBe(true)
    const other = body({ model: 'claude-sonnet-5-6', messages: [u('hi'), shared('Turn completion check'), a('ok')] })
    expect((other.messages as Array<Record<string, unknown>>).some(m => m.clear_at !== undefined)).toBe(false)
  })

  it('never clears persistent cross-turn guidance or state', () => {
    for (const kind of ['team-board-notice', 'timeline-cache-notice', 'plan-mode-notice', 'deepseek-v41-flash-anchor', 'goal-summary', 'progress-updates-language']) {
      const b = body({ model: 'claude-opus-5-6', messages: [u('hi'), notice(kind), a('ok')] })
      expect((b.messages as Array<Record<string, unknown>>).some(m => m.clear_at !== undefined), kind).toBe(false)
    }
  })

  it('keeps user fallback at illegal slots and when midConversationSystem is off or overridden', () => {
    const followedByUser = body({ model: 'claude-opus-5-6', messages: [u('u1'), notice('open-model-guard-notice'), u('u2'), a('ok')] })
    expect((followedByUser.messages as Array<Record<string, unknown>>).some(m => m.clear_at !== undefined)).toBe(false)
    expect(JSON.stringify(followedByUser.messages)).toContain('nudge text')

    const sonnet46 = body({ model: 'claude-sonnet-4-6', messages: [u('u1'), notice('open-model-guard-notice'), a('ok')] })
    expect((sonnet46.messages as Array<Record<string, unknown>>).some(m => m.clear_at !== undefined)).toBe(false)

    const overrideCatalog: ClaudeModelEntry[] = [{ ...resolveClaudeModel('claude-opus-5-6'), midConversationSystem: false }]
    const folded = buildClaudeRequestBody(options({ model: 'claude-opus-5-6', messages: [u('u1'), notice('open-model-guard-notice'), a('ok')] }), undefined, { catalog: overrideCatalog })
    expect((folded.messages as Array<Record<string, unknown>>).some(m => m.clear_at !== undefined)).toBe(false)
    expect(claudeBodyHasClearAt(folded)).toBe(false)
  })

  it('keeps cleared entries byte-identical in later turns and keeps the user history breakpoint when trailing', () => {
    const hist = [u('u1'), notice('kimi-repeat-breaker'), a('ans')]
    const b1 = body({ model: 'claude-opus-5-6', messages: hist })
    const b2 = body({ model: 'claude-opus-5-6', messages: [...hist, u('next turn'), a('ans2')] })
    const m1 = (b1.messages as Array<Record<string, unknown>>).find(m => m.clear_at !== undefined)
    const m2 = (b2.messages as Array<Record<string, unknown>>).find(m => m.clear_at !== undefined)
    expect(m1).toBeDefined()
    expect(m2).toEqual(m1)
    expect(JSON.stringify(m2)).not.toContain('cache_control')

    const trailing = body({ model: 'claude-opus-5-6', messages: [u('u1'), notice('kimi-repeat-breaker')] })
    const tMsgs = trailing.messages as Array<Record<string, unknown>>
    expect(tMsgs.at(-1)?.clear_at).toBe('next_user_message')
    expect(JSON.stringify(tMsgs[0])).toContain('cache_control')
  })

  it('mixed history: only turn-scoped reminders get clear_at while persistent rules stay in user form', () => {
    const msgs = [
      u('q1'),
      notice('progress-updates-nudge'),
      a('r1'),
      u('q2'),
      notice('team-board-notice', 'board policy stays'),
      a('r2'),
    ]
    const b = body({ model: 'claude-opus-5-6', messages: msgs })
    const out = b.messages as Array<Record<string, unknown>>
    const scoped = out.filter(m => m.clear_at !== undefined)
    expect(scoped).toHaveLength(1)
    expect(JSON.stringify(scoped[0])).toContain('nudge text')
    expect(JSON.stringify(scoped[0])).not.toContain('board policy stays')
    expect(JSON.stringify(out)).toContain('board policy stays')
    expect(claudeBodyHasClearAt(b)).toBe(true)
  })
})
