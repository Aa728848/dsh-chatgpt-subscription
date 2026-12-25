import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

const statePath = process.argv[2]
const logPath = process.argv[3]

const readState = () => {
  try {
    return JSON.parse(readFileSync(statePath, 'utf8'))
  } catch {
    return { next: 0, sessions: [], prompts: 0 }
  }
}

const state = readState()
const invalidate = () => writeFileSync(statePath, JSON.stringify(state))
const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
const fail = (id, message) => console.log(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message } }))

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    if (line.trim() === '') continue
    const request = JSON.parse(line)
    appendFileSync(logPath, JSON.stringify({ method: request.method, params: request.params }) + '\n')

    if (request.method === 'initialize') {
      const sessionCapabilities = {}
      if (process.env.ACP_RESUME !== '0') sessionCapabilities.resume = {}
      if (process.env.ACP_CLOSE !== '0') sessionCapabilities.close = {}
      if (process.env.ACP_LOAD === '1') sessionCapabilities.load = {}
      reply(request.id, {
        protocolVersion: 1,
        agentCapabilities: {
          ...(process.env.ACP_LOAD === '1' ? { loadSession: true } : {}),
          sessionCapabilities,
        },
        authMethods: [],
      })
      continue
    }

    if (request.method === 'session/new') {
      state.next += 1
      const sessionId = `s${state.next}`
      state.sessions.push(sessionId)
      invalidate()
      reply(request.id, { sessionId, models: { availableModels: [] }, configOptions: [] })
      continue
    }

    if (request.method === 'session/resume') {
      if (process.env.ACP_RESUME_FAIL === '1') {
        fail(request.id, 'resume refused')
      } else if (state.sessions.includes(request.params.sessionId)) {
        reply(request.id, {})
      } else {
        fail(request.id, 'unknown session')
      }
      continue
    }

    if (request.method === 'session/load') {
      if (process.env.ACP_LOAD_FAIL === '1' || !state.sessions.includes(request.params.sessionId)) {
        fail(request.id, 'load refused')
        continue
      }
      if (process.env.ACP_LOAD_EMPTY !== '1') {
        for (const update of [
          { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: process.env.ACP_LOAD_REPLAY_TEXT ?? 'first' } },
          ...(process.env.ACP_LOAD_SKIP_AGENT === '1'
            ? []
            : [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } }]),
        ]) {
          console.log(JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: request.params.sessionId, update },
          }))
        }
      }
      reply(request.id, {})
      continue
    }

    if (request.method === 'session/prompt') {
      state.prompts = (state.prompts ?? 0) + 1
      invalidate()
      if (process.env.ACP_PROMPT_CRASH_AT === String(state.prompts)) {
        process.exit(7)
      }
      if (process.env.ACP_QUOTA_AT === String(state.prompts)) {
        for (const text of ['⚠️ Indi', 'vidual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h5m19s.']) {
          console.log(JSON.stringify({
            jsonrpc: '2.0', method: 'session/update',
            params: {
              sessionId: request.params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
            },
          }))
        }
        reply(request.id, { stopReason: 'end_turn' })
        continue
      }
      if (process.env.ACP_TEXT_ERROR_AT === String(state.prompts)) {
        for (const text of ['⚠️ INVALID_AR', 'GUMENT (code 400): Request contains an invalid argument.']) {
          console.log(JSON.stringify({
            jsonrpc: '2.0', method: 'session/update',
            params: {
              sessionId: request.params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
            },
          }))
        }
        reply(request.id, { stopReason: 'end_turn' })
        continue
      }
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: request.params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
        },
      }))
      reply(request.id, { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } })
      continue
    }

    if (request.method === 'session/close' && process.env.ACP_CLOSE_FAIL === '1') {
      fail(request.id, 'close failed')
      continue
    }
    reply(request.id, {})
  }
})

process.stdin.on('end', () => process.exit(0))
