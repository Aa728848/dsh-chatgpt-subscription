import { expect, test } from 'vitest'
import type { GenerateOptions, Message } from '../../src/host/common/llm-compat.ts'
import { insertReasoningSeed, type SeedMessage } from '../../src/host/runtime/deepseek-v41-flash/reasoning-seed.ts'
import { buildQianwenChatRequest } from '../../src/host/providers/qianwen-token-plan/mapper.ts'
import { QianwenCredentialStore } from '../../src/host/providers/qianwen-token-plan/token-store.ts'
import { QIANWEN_CHAT_COMPLETIONS_URL, qianwenHeaders } from '../../src/host/providers/qianwen-token-plan/types.ts'

const MODEL = process.env.PROBE_MODEL ?? 'deepseek-v4.1-flash-1017'
const TOOLS = [{ name: 'read_changelog', description: 'Read changelog.', parameters: { type: 'object', properties: {} } }]
const CASES = [
  { name: 'updates', answer: /OpenDesign|千帆|Copilot/, prompt: '更新日志已给出，无需调用工具：OpenDesign 修复短断流重试；千帆扩展思考强度；Copilot 修复设备码登录。分析下最近的更新内容有哪些？用三个要点概括。' },
  { name: 'arithmetic', answer: /19/, prompt: '小明有 3 盒铅笔，每盒 8 支，送出 5 支后还剩多少？给出答案和一句计算说明。' },
]
const LEAKAGE = /run_code|consult_helper|顾问.{0,8}超时|FORM_EXERCISE|Plan noted/i
const K31_STYLE = /Should|Perhaps|Actually|But wait|Hmm|I should|I can|No need/i

function requestBody(prompt: string, seeded: boolean): Record<string, unknown> {
  const original: SeedMessage[] = [
    { role: 'system', content: [{ type: 'text', text: '你是乐于助人的编程助手。' }] },
    { role: 'user', content: [{ type: 'text', text: prompt }] },
  ]
  const messages = seeded ? insertReasoningSeed(original, 'qianwen-token-plan', MODEL) : original
  const options = { provider: 'qianwen-token-plan', model: MODEL, tools: TOOLS, messages: messages as unknown as Message[] } as unknown as GenerateOptions
  const request: Record<string, unknown> = {
    ...buildQianwenChatRequest(options).body,
    model: MODEL, stream: false, max_completion_tokens: 1600,
    reasoning_effort: 'high', enable_thinking: true, preserve_thinking: true,
  }
  delete request.stream_options
  if (seeded) {
    const assistants = (request.messages as Record<string, unknown>[]).filter(message => message.role === 'assistant')
    expect(assistants).toHaveLength(5)
    expect(assistants.every(message => message.content === '' && typeof message.reasoning_content === 'string')).toBe(true)
  }
  return request
}

async function send(apiKey: string, body: Record<string, unknown>) {
  const response = await fetch(QIANWEN_CHAT_COMPLETIONS_URL, {
    method: 'POST', headers: qianwenHeaders(apiKey), body: JSON.stringify(body), signal: AbortSignal.timeout(120_000),
  })
  const text = await response.text()
  let payload: any
  try { payload = JSON.parse(text) } catch { payload = undefined }
  const message = payload?.choices?.[0]?.message
  return {
    status: response.status,
    content: String(message?.content ?? ''),
    reasoning: String(message?.reasoning_content ?? ''),
    error: response.ok ? null : String(payload?.error?.message ?? text).replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]').slice(0, 200),
  }
}

test('Qwen V4.1 Flash 1017 keeps K3.1 style without exemplar answers', async () => {
  if (process.env.PROBE_REASONING_SEED !== '1') { console.log('DRY RUN: set PROBE_REASONING_SEED=1 for four live requests.'); return }
  const credentials = await new QianwenCredentialStore().read()
  expect(credentials).not.toBeNull()
  for (const item of CASES) for (const seeded of [false, true]) {
    const result = await send(credentials!.apiKey, requestBody(item.prompt, seeded))
    const label = `${item.name}/${seeded ? 'seeded' : 'baseline'}`
    const combined = `${result.reasoning}\n${result.content}`
    console.log(`${label}: status=${result.status} reasoning=${result.reasoning.length} k31style=${K31_STYLE.test(result.reasoning)} answer=${result.content.replace(/\s+/g, ' ').slice(0, 240)}`)
    console.log(`  thought: ${result.reasoning.replace(/\s+/g, ' ').slice(0, 1200)}`)
    expect(result.error, label).toBeNull()
    expect(result.content, `${label} answered the real prompt`).toMatch(item.answer)
   expect(result.content, `${label} returned a canned exemplar answer`).not.toMatch(/^\s*(?:Green|Blue|B|K|P-R-Q)[.!]?\s*$/i)
   expect(combined, `${label} leaked a concrete exemplar task`).not.toMatch(LEAKAGE)
    if (seeded) {
      expect(result.reasoning, `${label} discussed the seed instead of the task`).not.toMatch(/FORM_EXERCISE|previous messages|system says|practice round/i)
      expect(result.reasoning.toLowerCase(), `${label} lost the K3.1 task-focused form`).toContain('need')
      if (item.name === 'updates') expect(result.reasoning).toMatch(/OpenDesign/)
      if (item.name === 'arithmetic') {
        expect(result.reasoning).toMatch(/3\s*\*\s*8|24/)
        expect(result.reasoning).not.toMatch(/read_changelog/)
      }
    }
  }
}, 600_000)
