// A scripted ACP server for interruption tests. It keeps its sessions in a state file so a second
// process can resume them, logs every frame it receives, and acts on the prompt text:
//   HANG-<tag>           - say one chunk, then stay silent until `session/cancel`, which it confirms
//                          with `stopReason: "cancelled"` (DEAF: never confirm)
//   SLOW-<tag>-<ms>      - say "BEFORE ", stay silent for <ms>, then say "AFTER" and finish
//   SLOWTOOL-<tag>-<ms>  - say "BEFORE ", stay silent for <ms>, then call the first bridge tool and
//                          echo what the bridge answered
//   TOOL                 - call the first bridge tool and echo what the bridge answered
//   other                - answer "ok"
// Every tagged behaviour runs once per tag: a replay that quotes the same tag later is answered "ok".
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

const statePath = process.argv[2]
const logPath = process.argv[3]

const readState = () => {
  try {
    return JSON.parse(readFileSync(statePath, 'utf8'))
  } catch {
    return { next: 0, sessions: [], hung: [] }
  }
}

const state = readState()
const save = () => writeFileSync(statePath, JSON.stringify(state))
const log = (entry) => appendFileSync(logPath, JSON.stringify(entry) + '\n')
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const reply = (id, result) => send({ id, result })
const fail = (id, message) => send({ id, error: { code: -32603, message } })
const update = (sessionId, sessionUpdate, text) =>
  send({ method: 'session/update', params: { sessionId, update: { sessionUpdate, content: { type: 'text', text } } } })

/** Bridge descriptors by session, as `session/new` / `session/resume` handed them over. */
const bridges = new Map()
/** Prompts waiting for a cancellation, by session. */
const hanging = new Map()

async function callBridge(sessionId) {
  const bridge = bridges.get(sessionId)
  if (bridge === undefined) return 'NO_BRIDGE'
  const authorization = (bridge.headers || [])[0] ? bridge.headers[0].value : ''
  const listed = await fetch(bridge.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  }).then((response) => response.json())
  const name = listed.result.tools[0].name
  const answered = await fetch(bridge.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: {} } }),
  }).then((response) => response.json())
  const content = (answered.result || {}).content || []
  return content.map((block) => (block.type === 'image' ? `image:${block.mimeType}` : String(block.text || ''))).join('|')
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

    if (request.method === 'session/cancel') {
      const sessionId = request.params.sessionId
      const waiting = hanging.get(sessionId)
      if (waiting === undefined || waiting.deaf) continue
      hanging.delete(sessionId)
      update(sessionId, 'agent_message_chunk', ' [stopped]')
      reply(waiting.id, { stopReason: 'cancelled' })
      continue
    }
    if (request.id === undefined) continue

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
      const text = request.params.prompt.map((block) => String(block.text || '')).join('\n')
      const tag = /HANG-\w+/.exec(text)?.[0]
      if (tag !== undefined && !state.hung.includes(tag)) {
        state.hung.push(tag)
        save()
        hanging.set(sessionId, { id: request.id, deaf: text.includes('DEAF') })
        update(sessionId, 'agent_message_chunk', 'working')
        continue
      }
      const slow = /(SLOWTOOL|SLOW)-\w+?-(\d+)/.exec(text)
      if (slow !== null && !state.hung.includes(slow[0])) {
        state.hung.push(slow[0])
        save()
        const id = request.id
        update(sessionId, 'agent_message_chunk', 'BEFORE ')
        setTimeout(() => {
          if (slow[1] === 'SLOW') {
            update(sessionId, 'agent_message_chunk', 'AFTER')
            reply(id, { stopReason: 'end_turn' })
            return
          }
          void callBridge(sessionId).then((shown) => {
            update(sessionId, 'agent_message_chunk', `GOT=${shown}`)
            reply(id, { stopReason: 'end_turn' })
          })
        }, Number(slow[2]))
        continue
      }
      if (text.includes('TOOL')) {
        const id = request.id
        void callBridge(sessionId).then((shown) => {
          update(sessionId, 'agent_message_chunk', `GOT=${shown}`)
          reply(id, { stopReason: 'end_turn' })
        })
        continue
      }
      update(sessionId, 'agent_message_chunk', 'ok')
      reply(request.id, { stopReason: 'end_turn' })
      continue
    }
    reply(request.id, {})
  }
})

process.stdin.on('end', () => process.exit(0))
