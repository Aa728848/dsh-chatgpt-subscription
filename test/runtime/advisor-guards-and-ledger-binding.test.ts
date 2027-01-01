// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { heldMandatesOfSession } from '../../src/host/runtime/dispatch-ledger/binding.ts'
import { ownMandateOf } from '../../src/host/runtime/dispatch-ledger/guard.ts'
import { ADVISOR_CONSULT_CALL_ID, AdvisorService } from '../../src/host/runtime/advisor/index.ts'
import { AdvisorSelectionStore, type AdvisorDefaults } from '../../src/host/runtime/advisor/selection-store.ts'
import { ADVISOR_DEFAULT_SESSION_TOKEN_BUDGET } from '../../src/shared/advisor-contracts.ts'
import { createToolResultMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function fenced(header: Record<string, unknown>, body: string): string {
  return '```dsh-mandate-v2\n' + JSON.stringify(header) + '\n```\n\n' + body
}

describe('dispatch-ledger heldMandatesOfSession steer protection', () => {
  it('keeps the original dispatch header when a steer with the same namespace arrives later', () => {
    const policy = { id: 'dsh-dispatch-ledger', version: '1', sha256: '3f9a1c2b3c4d5e6f' }
    const dispatchHeader = {
      v: 2,
      kind: 'dispatch',
      brief_id: 'b-1',
      run_id: 'r-1',
      idem: 'i-1',
      mandate_version: 1,
      prompt_ref: 'plan-v1',
      policy,
      role: 'executor',
      task: ['task://req-1'],
      boundary: ['src/**'],
      followup: ['ctx://plan-v1'],
      parent_mandate: null,
    }
    const steerHeader = {
      v: 2,
      kind: 'steer',
      brief_id: 'b-1',
      run_id: 'r-1',
      idem: 'i-1',
      mandate_version: 1,
      prompt_ref: 'plan-v1',
      policy,
      grant: { context: ['ctx://plan-v1'] },
    }
    const childSession = {
      id: 'child-1',
      header: { parentSession: 'parent-1', origin: 'subagent' },
      events: [
        {
          type: 'user/message',
          seq: 1,
          data: { content: [{ type: 'text', text: fenced(dispatchHeader, 'Role: executor\nImplement feature.') }] },
        },
        {
          type: 'agent/inbox/spliced',
          seq: 2,
          data: {
            inserted: [{
              content: [{ type: 'text', text: fenced(steerHeader, 'Continue with extra context.') }],
            }],
          },
        },
      ],
    }

    const held = heldMandatesOfSession(childSession)
    expect(held).toHaveLength(1)
    expect(held[0]?.kind).toBe('dispatch')
    expect(ownMandateOf(childSession)).toMatchObject({ kind: 'dispatch', brief_id: 'b-1', run_id: 'r-1', idem: 'i-1' })
  })
})

describe('advisor evidence budget and pending consult_advisor stripping', () => {
  async function createService(captured: GenerateOptions[], contextWindow = 100_000) {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-advisor-guard-'))
    tempDirs.push(dir)
    const defaults = (): AdvisorDefaults => ({
      enabled: false,
      selection: null,
      maxTokens: 4_000,
      timeoutMs: 60_000,
      maxRetries: 0,
      contextTokenBudget: contextWindow,
      sessionTokenBudget: ADVISOR_DEFAULT_SESSION_TOKEN_BUDGET,
    })
    const store = new AdvisorSelectionStore(defaults, join(dir, 'advisor.json'))
    await store.update('sess-1', { enabled: true, selection: { provider: 'relayone', model: 'advisor-m' } })
    const llm = {
      resolveModelInfo: async () => ({
        provider: 'relayone',
        id: 'advisor-m',
        contextWindow,
        maxTokens: 4_000,
        inputModalities: ['text'],
      }),
      async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        captured.push(options)
        yield { type: 'text-delta', index: 0, text: 'Proceed with option A.' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    return new AdvisorService(store, llm)
  }

  it('returns budget-exhausted instead of silently dropping submitted evidence when evidenceTokens <= 0', async () => {
    const captured: GenerateOptions[] = []
    // Tiny context window leaves zero room for submitted evidence.
    const service = await createService(captured, 5_000)
    const agent = {
      id: 'sess-1',
      options: { provider: 'kimi-code', model: 'main-m' },
      session: {
        id: 'sess-1',
        deriveMessages: () => [
          { role: 'system' as const, content: [{ type: 'text' as const, text: 'S'.repeat(8_000) }] },
          { role: 'user' as const, content: [{ type: 'text' as const, text: 'Need review.' }] },
        ],
      },
    }
    const result = await service.consult({
      question: 'Should we ship this?',
      evidence: 'Critical error trace that must not be silently dropped.',
    }, agent, new AbortController().signal)
    expect(result.status).toBe('budget-exhausted')
    expect(result.detail).toContain('submitted evidence')
    expect(captured).toHaveLength(0)
  })

  it('strips only the current in-flight consult_advisor tool-call block while preserving completed advisor calls', async () => {
    const captured: GenerateOptions[] = []
    const service = await createService(captured, 100_000)
    const agent = {
      id: 'sess-1',
      options: { provider: 'kimi-code', model: 'main-m' },
      session: {
        id: 'sess-1',
        deriveMessages: () => [
          { role: 'user' as const, content: [{ type: 'text' as const, text: 'Investigate bug.' }] },
          // Completed earlier advisor call: must be preserved.
          {
            role: 'assistant' as const,
            content: [{ type: 'tool-call' as const, id: 'call-old', name: 'consult_advisor', arguments: '{"question":"old"}' }],
          },
          createToolResultMessage({
            callId: 'call-old' as never,
            content: [{ type: 'text', text: 'earlier advice' }],
            isError: false,
          }),
          // Current in-flight advisor call (no tool-result yet): must be stripped.
          {
            role: 'assistant' as const,
            content: [
              { type: 'reasoning' as const, text: 'thinking' },
              { type: 'tool-call' as const, id: 'call-current', name: 'consult_advisor', arguments: '{"question":"current"}' },
            ],
          },
        ],
      },
    }
    const result = await service.consult({
      question: 'Which fix is safer?',
      [ADVISOR_CONSULT_CALL_ID]: 'call-current',
    }, agent, new AbortController().signal)
    expect(result.status).toBe('ok')
    expect(captured).toHaveLength(1)
    const serialized = JSON.stringify(captured[0]!.messages)
    expect(serialized).not.toContain('call-current')
    expect(serialized).toContain('earlier advice')
  })
})
