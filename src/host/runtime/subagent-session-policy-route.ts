import type { IncomingMessage, ServerResponse } from 'node:http'
import { isSameOriginMutation } from '../common/same-origin.ts'
import { SUBAGENT_SESSION_POLICY_PATH, type SubagentSessionPolicyDto } from '../../shared/subagent-session-policy.ts'

export interface SubagentSessionPolicyRouteDeps {
  read(sessionId: string): SubagentSessionPolicyDto | undefined
  write(sessionId: string, input: unknown): SubagentSessionPolicyDto | Promise<SubagentSessionPolicyDto>
}

export function createSubagentSessionPolicyHandler(deps: SubagentSessionPolicyRouteDeps) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      if (request.method === 'GET') {
        const sessionId = new URL(request.url ?? '/', 'http://dsh.local').searchParams.get('session') ?? ''
        if (sessionId === '') return send(response, 400, { ok: false, error: { code: 'bad-request', message: 'A session query parameter is required.' } })
        return send(response, 200, { ok: true, value: deps.read(sessionId) ?? null })
      }
      if (request.method === 'POST') {
        if (!isSameOriginMutation(request)) return send(response, 403, { ok: false, error: { code: 'forbidden', message: 'Cross-origin request refused.' } })
        const body = await readJson(request) as { sessionId?: unknown; policy?: unknown } | null
        if (typeof body?.sessionId !== 'string' || body.sessionId === '' || body.policy === undefined) {
          return send(response, 400, { ok: false, error: { code: 'bad-request', message: 'Expected { sessionId, policy }.' } })
        }
        return send(response, 200, { ok: true, value: await deps.write(body.sessionId, body.policy) })
      }
      response.setHeader('allow', 'GET, POST')
      return send(response, 405, { ok: false, error: { code: 'bad-request', message: 'Method not allowed.' } })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return send(response, 400, { ok: false, error: { code: 'bad-request', message } })
    }
  }
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(body))
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    size += buffer.length
    if (size > 32 * 1024) throw new Error('Request body too large.')
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return text === '' ? null : JSON.parse(text)
}

export { SUBAGENT_SESSION_POLICY_PATH }
