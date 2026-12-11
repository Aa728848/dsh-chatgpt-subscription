// A scripted ACP server for the bridge gateway. It advertises the official system-prompt append
// extension (ACP_NO_APPEND=1 hides it), keeps its sessions in a state file so a second process can
// resume them, logs every frame, and acts on the prompt text:
//   LIST          - list the bridge's tools and answer with their names
//   CALL <json>   - call the gateway tool with <json> as its arguments and echo what came back
//   other         - answer "ok"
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
const save = () => writeFileSync(statePath, JSON.stringify(state))
const log = (entry) => appendFileSync(logPath, JSON.stringify(entry) + '\n')
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const reply = (id, result) => send({ id, result })
const fail = (id, message) => send({ id, error: { code: -32603, message } })
const say = (sessionId, text) =>
  send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })

const bridges = new Map()

async function rpc(sessionId, body) {
  const bridge = bridges.get(sessionId)
  const authorization = (bridge.headers || [])[0] ? bridge.headers[0].value : ''
  const response = await fetch(bridge.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }),
  })
  return response.json()
}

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
    log({ method: request.method, params: request.params })
    if (request.id === undefined) continue

    if (request.method === 'initialize') {
      reply(request.id, {
        protocolVersion: 1,
        agentCapabilities: {
          sessionCapabilities: { resume: {}, close: {} },
          ...(process.env.ACP_NO_APPEND === '1' ? {} : { _meta: { antigravity: { systemPrompt: { append: true } } } }),
        },
        authMethods: [],
      })
      continue
    }
    if (request.method === 'session/new') {
      state.next += 1
      const sessionId = `g${state.next}`
      state.sessions.push(sessionId)
      save()
      bridges.set(sessionId, (request.params.mcpServers || [])[0])
      reply(request.id, { sessionId, models: { availableModels: [] }, configOptions: [] })
      continue
    }
    if (request.method === 'session/resume') {
      if (!state.sessions.includes(request.params.sessionId)) {
        fail(request.id, 'unknown session')
        continue
      }
      bridges.set(request.params.sessionId, (request.params.mcpServers || [])[0])
      reply(request.id, {})
      continue
    }
    if (request.method === 'session/prompt') {
      const sessionId = request.params.sessionId
      const id = request.id
      const text = request.params.prompt.map((block) => String(block.text || '')).join('\n')
      if (text.includes('LIST')) {
        void rpc(sessionId, { method: 'tools/list' }).then((answer) => {
          say(sessionId, 'TOOLS=' + answer.result.tools.map((tool) => tool.name).join(','))
          reply(id, { stopReason: 'end_turn' })
        })
        continue
      }
      const call = /CALL (\{.*\})/.exec(text)
      if (call !== null) {
        void rpc(sessionId, { method: 'tools/call', params: { name: 'dsh_call', arguments: JSON.parse(call[1]) } }).then((answer) => {
          const result = answer.result || {}
          const shown = (result.content || []).map((block) => String(block.text || '')).join('|')
          say(sessionId, (result.isError ? 'ERROR=' : 'GOT=') + shown)
          reply(id, { stopReason: 'end_turn' })
        })
        continue
      }
      say(sessionId, 'ok')
      reply(id, { stopReason: 'end_turn' })
      continue
    }
    reply(request.id, {})
  }
})

process.stdin.on('end', () => process.exit(0))
