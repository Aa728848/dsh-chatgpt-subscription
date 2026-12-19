import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { AwsQuickAdapter } from '../../../src/host/providers/aws-quick/adapter.ts'
import { AwsQuickSettingsStore } from '../../../src/host/providers/aws-quick/settings.ts'
import type { AwsQuickOutpost } from '../../../src/host/providers/aws-quick/outpost.ts'
import type { QuickConnection, QuickStreamEvent } from '../../../src/host/providers/aws-quick/client.ts'

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> { const out: StreamChunk[] = []; for await (const chunk of stream) out.push(chunk); return out }
function connection() {
  const state = { sent: '', attachments: undefined as unknown }
  return { state, connection: {
    sendUser: (text: string, _mode: unknown, _effort: unknown, attachments: unknown) => { state.sent = text; state.attachments = attachments },
    setSignal: () => undefined, setActivity: () => undefined, setApprovalResolver: () => undefined, close: () => undefined,
    events: async function* (): AsyncGenerator<QuickStreamEvent> { yield { kind: 'text', delta: 'ok' }; yield { kind: 'done', reason: 'stop' } },
  } as unknown as QuickConnection }
}
function tempSettings(): Promise<string> { return fs.mkdtemp(path.join(os.tmpdir(), 'dsh-aws-quick-oob-')).then((dir) => path.join(dir, 'settings.json')) }

describe('AWS Quick oversized DSH prompt delivery', () => {
  it('moves an oversized transcript out of band and opens the socket with the delivery session id', async () => {
    const file = await tempSettings(); const fake = connection(); let opened: Record<string, unknown> | undefined
    const outpost = { session: vi.fn(async () => ({ jwt: 'jwt', wsHost: 'chat.desktop.quick.aws.dev', tenantUrl: 'https://chat.desktop.quick.aws.dev', surface: 'QUICK_WORK_DESKTOP_WINDOWS', provider: 'social' })), dispose: async () => undefined } as unknown as AwsQuickOutpost
    const uploadAttachment = vi.fn(async (_session: unknown, input: { text?: string; workingSessionId?: string }) => ({ type: 'file' as const, name: 'context.txt', size: Buffer.byteLength(input.text ?? ''), mimeType: 'text/plain', path: 'files/context.txt', attachmentId: 'att-1', contentSha256: 'a'.repeat(64) }))
    try {
      const adapter = new AwsQuickAdapter({ settings: new AwsQuickSettingsStore(file), outpost, uploadAttachment, openConnection: async (input) => { opened = input as unknown as Record<string, unknown>; return fake.connection } })
      const long = '很长上下文 🙏 '.repeat(6000)
      await collect(adapter.stream({ model: 'quick-balanced', sessionId: 's-oob', messages: [{ role: 'user', content: [{ type: 'text', text: long }] }], tools: [] } as never))
      expect(uploadAttachment).toHaveBeenCalledTimes(1)
      const upload = uploadAttachment.mock.calls[0]!; expect(upload[1].text).toContain(long.slice(-50)); expect(upload[0]).toMatchObject({ jwt: 'jwt' })
      expect(opened?.workingSessionId).toBeTruthy(); expect(upload[1].workingSessionId).toBe(opened?.workingSessionId)
      expect(fake.state.sent).not.toContain('很长上下文'); expect(fake.state.sent).toContain('context.txt')
      expect(fake.state.attachments).toEqual([{ type: 'file', name: 'context.txt', size: expect.any(Number), mimeType: 'text/plain', path: 'files/context.txt', attachmentId: 'att-1', contentSha256: 'a'.repeat(64) }])
      expect((fake.state.attachments as Array<{ size: number }>)[0]!.size).toBeGreaterThan(Buffer.byteLength(long))
      await adapter.dispose()
    } finally { await fs.rm(file).catch(() => undefined); await fs.rmdir(path.dirname(file)).catch(() => undefined) }
  })
  it('falls back to the bounded inline request when out-of-band upload fails', async () => {
    const file = await tempSettings(); const fake = connection()
    const outpost = { session: vi.fn(async () => ({ jwt: 'jwt', wsHost: 'chat.desktop.quick.aws.dev', tenantUrl: 'https://chat.desktop.quick.aws.dev', surface: 'QUICK_WORK_DESKTOP_WINDOWS', provider: 'social' })), dispose: async () => undefined } as unknown as AwsQuickOutpost
    try {
      const adapter = new AwsQuickAdapter({ settings: new AwsQuickSettingsStore(file), outpost, uploadAttachment: async () => { throw new Error('offline') }, openConnection: async () => fake.connection })
      const chunks = await collect(adapter.stream({ model: 'quick-balanced', sessionId: 's-fallback', messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(80_000) }] }], tools: [] } as never))
      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(Buffer.byteLength(fake.state.sent, 'utf8')).toBeLessThanOrEqual(64 * 1024)
      expect(fake.state.attachments).toEqual([])
      await adapter.dispose()
    } finally { await fs.rm(file).catch(() => undefined); await fs.rmdir(path.dirname(file)).catch(() => undefined) }
  })
})
