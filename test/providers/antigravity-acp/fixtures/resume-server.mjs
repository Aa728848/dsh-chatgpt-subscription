import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

const statePath = process.argv[2]
const logPath = process.argv[3]

const readState = () => {
  try {
    return JSON.parse(readFileSync(statePath, 'utf8'))
  } catch {
    return { next: 0, sessions: [] }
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
      reply(request.id, {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } },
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
      if (state.sessions.includes(request.params.sessionId)) {
        reply(request.id, {})
      } else {
        fail(request.id, 'unknown session')
      }
      continue
    }

    if (request.method === 'session/prompt') {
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

    reply(request.id, {})
  }
})

process.stdin.on('end', () => process.exit(0))
