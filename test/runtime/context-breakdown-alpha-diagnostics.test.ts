// @vitest-environment node

import { describe, expect, it } from 'vitest'
import {
  analyzeSessionContextBreakdown,
  buildContextBreakdownResponse,
  makeContextBreakdownRoute,
} from '../../src/host/runtime/meter/context-breakdown.ts'
import {
  MAX_CONTEXT_OMITTED_STORED,
  type ContextBreakdownDetailDto,
} from '../../src/shared/runtime-meter.ts'

function sessionWith(events: Array<Record<string, unknown>>): { id: string; events: Array<Record<string, unknown>> } {
  return { id: 'sess-diag', events }
}

function textMessage(role: string, text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    message: { role, content: [{ type: 'text', text }], ...extra },
  }
}

describe('context-breakdown Alpha compaction and request trace diagnostics', () => {
  it('从最后一次 compaction/end 之前的真实 compaction/summary 读取 omittedSeqs 与 toolResultLimits，且不重复计量摘要正文', () => {
    const events: Array<Record<string, unknown>> = [
      { type: 'user/message', seq: 1, time: 1000, data: textMessage('user', 'hello world') },
      { type: 'compaction/summary', seq: 21, time: 1010, data: {
        compactionId: 'cmp-1',
        summary: [{ type: 'text', text: 'SUMMARY_BODY_SHOULD_NOT_DOUBLE_COUNT' }],
        shadowedRange: { start: 2, end: 19 },
        shadowedSeqs: [2, 3, 4],
        omittedSeqs: [20, 15, 12, 13, 14, 12, -1, 1.5, 'x'],
        toolResultLimits: { thresholdChars: 8192, headChars: 1024, tailChars: 256 },
        shadowedTokenCount: 100,
        provider: 'p',
        model: 'm',
      } },
      { type: 'user/message', seq: 22, time: 1011, data: textMessage('user', 'checkpoint text') },
      { type: 'compaction/end', seq: 23, time: 1012, data: { compactionId: 'cmp-1', turn: 1 } },
      { type: 'user/message', seq: 24, time: 1013, data: textMessage('user', 'after compaction') },
    ]
    const detail = analyzeSessionContextBreakdown(sessionWith(events), {})
    expect(detail).toBeDefined()
    expect(detail!.summaryDiagnostics).toEqual({
      summaryEventSeq: 21,
      omittedCount: 5,
      omittedSeqs: [12, 13, 14, 15, 20],
      toolResultLimits: { thresholdChars: 8192, headChars: 1024, tailChars: 256 },
    })

    const noMeta = analyzeSessionContextBreakdown(sessionWith(events.filter(e => e['type'] !== 'compaction/summary')), {})
    expect(detail!.totalEstimatedTokens).toBe(noMeta!.totalEstimatedTokens)
    expect(JSON.stringify(detail)).not.toContain('SUMMARY_BODY_SHOULD_NOT_DOUBLE_COUNT')

    const viaBuild = buildContextBreakdownResponse({ listSessions: () => [sessionWith(events)] }, 'sess-diag')
    expect(viaBuild.selected?.summaryDiagnostics?.omittedSeqs).toEqual([12, 13, 14, 15, 20])
  })

  it('旧版 compaction/summary 缺字段、空 omittedSeqs 或非法 limits 时不输出新摘要诊断字段', () => {
    const mk = (data: Record<string, unknown>) => sessionWith([
      { type: 'compaction/summary', seq: 5, time: 10, data: { summary: [], ...data } },
      { type: 'compaction/end', seq: 6, time: 11, data: {} },
    ])
    expect(analyzeSessionContextBreakdown(mk({ shadowedSeqs: [1, 2], summary: [{ type: 'text', text: 's' }] }), {})?.summaryDiagnostics).toBeUndefined()
    expect(analyzeSessionContextBreakdown(mk({ omittedSeqs: [] }), {})?.summaryDiagnostics).toBeUndefined()
    expect(analyzeSessionContextBreakdown(mk({
      omittedSeqs: [],
      toolResultLimits: { thresholdChars: Number.NaN, headChars: 1, tailChars: 1 },
    }), {})?.summaryDiagnostics).toBeUndefined()
    expect(analyzeSessionContextBreakdown(mk({
      toolResultLimits: { thresholdChars: 0, headChars: 10, tailChars: 10 },
    }), {})?.summaryDiagnostics).toBeUndefined()

    // Latest summary has no extra fields: do not resurrect an older summary's fields.
    const twoSummaries = sessionWith([
      { type: 'compaction/summary', seq: 5, time: 10, data: { omittedSeqs: [1, 2] } },
      { type: 'compaction/end', seq: 6, time: 11, data: {} },
      { type: 'compaction/summary', seq: 20, time: 20, data: { summary: [] } },
      { type: 'compaction/end', seq: 21, time: 21, data: {} },
    ])
    expect(analyzeSessionContextBreakdown(twoSummaries, {})?.summaryDiagnostics).toBeUndefined()

    // Only one new field present is still surfaced independently.
    const limitsOnly = analyzeSessionContextBreakdown(mk({
      toolResultLimits: { thresholdChars: 4096, headChars: 512, tailChars: 128 },
    }), {})
    expect(limitsOnly?.summaryDiagnostics).toEqual({
      summaryEventSeq: 5,
      toolResultLimits: { thresholdChars: 4096, headChars: 512, tailChars: 128 },
    })
    expect(limitsOnly?.summaryDiagnostics?.omittedSeqs).toBeUndefined()
  })

  it('omittedSeqs 存储有上界且 count 记录去重后总数', () => {
    const many = Array.from({ length: 2000 }, (_, i) => 2000 - i)
    const detail = analyzeSessionContextBreakdown(sessionWith([
      { type: 'compaction/summary', seq: 7, time: 10, data: { omittedSeqs: many } },
    ]), {})
    expect(detail?.summaryDiagnostics?.omittedCount).toBe(2000)
    expect(detail?.summaryDiagnostics?.omittedSeqs).toHaveLength(MAX_CONTEXT_OMITTED_STORED)
  })

  it('omittedCount 对完整 omittedSeqs 去重计数（>4096 不在截断处少报，混入重复/非法项也只计合法唯一值）', () => {
    const items: unknown[] = []
    for (let i = 1; i <= 5200; i += 1) items.push(i)
    // Duplicates of existing values and invalid entries do not inflate distinct count.
    for (let i = 1; i <= 300; i += 1) items.push(i)
    items.push(-1, 1.5, Number.NaN, '99', null)
    const detail = analyzeSessionContextBreakdown(sessionWith([
      { type: 'compaction/summary', seq: 9, time: 10, data: { omittedSeqs: items } },
    ]), {})
    expect(detail?.summaryDiagnostics?.omittedCount).toBe(5200)
    expect(detail?.summaryDiagnostics?.omittedSeqs).toHaveLength(MAX_CONTEXT_OMITTED_STORED)
    expect(detail?.summaryDiagnostics?.omittedSeqs?.[0]).toBe(1)
    expect(detail?.summaryDiagnostics?.omittedSeqs?.at(-1)).toBe(256)
  })

  it('从 assistant/message 成功 finish chunk 顶层读取 requestId/traceId（真实持久化 stream 记录）', () => {
    const detail = analyzeSessionContextBreakdown(sessionWith([
      {
        type: 'assistant/message',
        seq: 40,
        time: 2000,
        data: {
          turn: 3,
          step: 2,
          message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
          stream: [
            { type: 'reasoning-chunks', time0: 1900, index: 0, dt: [], texts: ['thinking'] },
            { type: 'chunk', time: 1999, chunk: { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } } },
            { type: 'chunk', time: 2000, chunk: { type: 'finish', reason: { kind: 'stop' }, requestId: 'req-ok-123', traceId: 'trace-ok-456' } },
          ],
        },
      },
    ]), {})
    expect(detail?.requestTrace).toEqual({
      requestId: 'req-ok-123',
      traceId: 'trace-ok-456',
      turn: 3,
      step: 2,
      eventSeq: 40,
    })
  })

  it('从 assistant/attempt 的 failure 与 turn/end 的 reason.error 读取；只有 traceId 时不拼接旧请求的 requestId', () => {
    const events: Array<Record<string, unknown>> = [
      {
        type: 'assistant/message',
        seq: 10,
        time: 100,
        data: {
          turn: 1,
          step: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          stream: [{ type: 'chunk', time: 100, chunk: { type: 'finish', reason: { kind: 'stop' }, requestId: 'req-old', traceId: 'trace-old' } }],
        },
      },
      {
        type: 'assistant/attempt',
        seq: 20,
        time: 200,
        data: {
          turn: 2,
          step: 1,
          stream: [{ type: 'chunk', time: 200, chunk: {
            type: 'finish',
            reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'limited', traceId: 'trace-only-new' } },
          } }],
        },
      },
    ]
    const traceOnly = analyzeSessionContextBreakdown(sessionWith(events), {})
    expect(traceOnly?.requestTrace).toEqual({ traceId: 'trace-only-new', turn: 2, step: 1, eventSeq: 20 })

    events.push({
      type: 'turn/end',
      seq: 21,
      time: 210,
      data: { turn: 2, reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'down', requestId: 'req-turn-end', traceId: 'trace-turn-end' } } },
    })
    const fromTurnEnd = analyzeSessionContextBreakdown(sessionWith(events), {})
    expect(fromTurnEnd?.requestTrace).toEqual({ requestId: 'req-turn-end', traceId: 'trace-turn-end', turn: 2, eventSeq: 21 })
  })

  it('跳过无 ID 的 finish chunk 读取最近可获得的标识，缺字段旧事件返回 undefined，敏感 headers 绝不外泄', () => {
    const latestNoIds = {
      type: 'assistant/message',
      seq: 31,
      time: 300,
      data: {
        turn: 4,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
        stream: [{ type: 'chunk', time: 300, chunk: { type: 'finish', reason: { kind: 'stop' }, headers: { authorization: 'Bearer SECRET_TOKEN' } } }],
      },
    }
    const olderWithIds = {
      type: 'assistant/message',
      seq: 30,
      time: 290,
      data: {
        turn: 3,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: 'earlier' }] },
        stream: [{ type: 'chunk', time: 290, chunk: { type: 'finish', reason: { kind: 'stop' }, requestId: 'req-earlier' } }],
      },
    }
    const found = analyzeSessionContextBreakdown(sessionWith([olderWithIds, latestNoIds]), {})
    expect(found?.requestTrace).toEqual({ requestId: 'req-earlier', turn: 3, step: 1, eventSeq: 30 })
    expect(JSON.stringify(found)).not.toContain('SECRET_TOKEN')

    const oldSession = sessionWith([
      { type: 'user/message', seq: 1, time: 1, data: textMessage('user', 'hi') },
      latestNoIds,
    ])
    expect(analyzeSessionContextBreakdown(oldSession, {})?.requestTrace).toBeUndefined()

    const badIds = analyzeSessionContextBreakdown(sessionWith([{
      ...olderWithIds,
      data: {
        ...olderWithIds.data,
        stream: [{ type: 'chunk', time: 290, chunk: {
          type: 'finish',
          reason: { kind: 'stop' },
          requestId: 'bad\nheader\r\ninjection',
          traceId: 'x'.repeat(500),
        } }],
      },
    }]), {})
    expect(badIds?.requestTrace).toBeUndefined()
  })

  it('makeContextBreakdownRoute 通过 GET 返回新 DTO 字段，非 GET 仍 405', async () => {
    const session = sessionWith([
      { type: 'compaction/summary', seq: 5, time: 10, data: { omittedSeqs: [3, 4], toolResultLimits: { thresholdChars: 1000, headChars: 100, tailChars: 50 } } },
      { type: 'compaction/end', seq: 6, time: 11, data: {} },
    ])
    const route = makeContextBreakdownRoute({ listSessions: () => [session] })
    const runHandler = (method: string, url: string): Promise<{ status: number; body: string; headers: Record<string, unknown> }> =>
      new Promise((resolve) => {
        const headers: Record<string, unknown> = {}
        const res = {
          setHeader(name: string, value: unknown) { headers[name] = value },
          writeHead(status: number, hdrs?: Record<string, unknown>) { headers['status'] = status; if (hdrs) Object.assign(headers, hdrs) },
          end(body: string) { resolve({ status: Number(headers['status'] ?? 0), body, headers }) },
        }
        route.handler({ method, url } as never, res as never)
      })

    const get = await runHandler('GET', '/api/dsh-chatgpt-subscription/runtime/context-breakdown?sessionId=sess-diag')
    expect(get.status).toBe(200)
    const parsed = JSON.parse(get.body) as { ok: boolean; value: { selected: ContextBreakdownDetailDto } }
    expect(parsed.ok).toBe(true)
    expect(parsed.value.selected.summaryDiagnostics?.omittedSeqs).toEqual([3, 4])

    const post = await runHandler('POST', route.path)
    expect(post.status).toBe(405)
    expect(post.headers['allow']).toBe('GET')
  })
})
