import { describe, expect, it, vi } from 'vitest'
import { createCodexDotsTools } from '../../../src/host/providers/codex-chatgpt/codex-dots.ts'
import type { OAuthService } from '../../../src/host/providers/codex-chatgpt/oauth-service.ts'
import type { SubscriptionPreferenceStore } from '../../../src/host/providers/codex-chatgpt/preferences.ts'

const exec = { signal: new AbortController().signal, callId: 'call-1' } as never

function preferences(enabled: boolean): SubscriptionPreferenceStore {
  return { status: () => ({ dotsEnabled: enabled }) } as unknown as SubscriptionPreferenceStore
}

function oauth(): OAuthService {
  return {
    credentials: vi.fn(async () => ({ accessToken: 'test-token', accountId: 'acct-1', expiresAt: Date.now() + 60_000 })),
  } as unknown as OAuthService
}

function toolSet(fetchFn: typeof fetch, enabled = true) {
  return createCodexDotsTools(oauth(), preferences(enabled), { fetchFn })
}

describe('Codex Dots tools', () => {
  it('refuses every call while the settings switch is off', async () => {
    const fetchFn = vi.fn<typeof fetch>()
    const tools = toolSet(fetchFn, false)
    for (const tool of tools) {
      const args = tool.name === 'chatgpt_dots_send' ? { message: 'hello' } : {}
      await expect(tool.execute(args, exec)).rejects.toThrow(/disabled/i)
    }
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('lists Dots through the TBO endpoint and keeps the room id', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      items: [{ id: 'dot-1', display_name: 'Alfred', messaging_room_id: 'room-1', is_primary: true, status: 'active' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const tools = toolSet(fetchFn)
    const list = tools.find(tool => tool.name === 'chatgpt_dots_list')!
    const output = await list.execute({}, exec) as unknown as { dots: Array<{ id: string; roomId: string }> }
    expect(output.dots).toEqual([expect.objectContaining({ id: 'dot-1', roomId: 'room-1' })])
    expect(String(fetchFn.mock.calls[0]?.[0])).toContain('/backend-api/tbo?limit=25')
  })

  it('sends a message with an idempotency token and returns the accepted message id', async () => {
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      if (url.includes('/tbo')) {
        return new Response(JSON.stringify({
          items: [{ id: 'dot-1', display_name: 'Alfred', messaging_room_id: 'room-1', is_primary: true, status: 'active' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      const body = JSON.parse(String(init?.body)) as { request_id: string; idempotency_token: string; content: { text: string } }
      expect(body.request_id).toBe(body.idempotency_token)
      expect(body.content.text).toBe('hello')
      return new Response(JSON.stringify({
        message: { id: 'msg-1', account_user_id: 'user-1', content: { text: 'hello' }, created_at: new Date().toISOString() },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    const tools = toolSet(fetchFn)
    const send = tools.find(tool => tool.name === 'chatgpt_dots_send')!
    const output = await send.execute({ message: 'hello' }, exec) as unknown as { message: { id: string } }
    expect(output.message.id).toBe('msg-1')
    expect(String(fetchFn.mock.calls[1]?.[0])).toContain('/backend-api/messaging/rooms/room-1/messages')
  })
})
