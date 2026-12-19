/**
 * The ACP stdio client: framing, correlation and classification.
 *
 * Everything here runs against a real spawned Node process rather than a fake
 * object, because the two things most likely to break are both process-level:
 * a frame split across chunk boundaries, and a child that dies mid-request.
 */
import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, writeFileSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AcpClient, AcpError, readAcpSessionCapabilities, supportsAcpSystemPromptAppend } from '../../../src/host/providers/antigravity-acp/acp-client.ts'

const READ_LINE_SERVER = `
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    if (!line.trim()) continue
    const request = JSON.parse(line)
    if (request.method === 'split') {
      process.stdout.write('null\\n')
      // One response, emitted in three pieces with no newline until the end:
      // a decoder that split on chunk boundaries would lose it.
      const payload = JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { text: 'AB' + 'CD' } })
      process.stdout.write(payload.slice(0, 8))
      setTimeout(() => process.stdout.write(payload.slice(8, 20)), 10)
      setTimeout(() => process.stdout.write(payload.slice(20) + '\\n'), 20)
      continue
    }
    if (request.method === 'notify-first') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: request.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'delta' } } },
      }) + '\\n')
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { ok: true } }) + '\\n')
      continue
    }
    if (request.method === 'boom') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'Authentication required' } }) + '\\n')
      continue
    }
    if (request.method === 'die') {
      process.exit(3)
    }
    if (request.method === 'environment') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {
        tmp: process.env.TMP,
        temp: process.env.TEMP,
        tmpdir: process.env.TMPDIR,
      } }) + '\\n')
      continue
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {} }) + '\\n')
  }
})
`

describe('AcpClient', () => {
  it('reassembles one JSON-RPC response split across chunks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-client-test-'))
    const file = join(dir, 'server.mjs')
    writeFileSync(file, READ_LINE_SERVER, 'utf8')
    const client = new AcpClient({ command: process.execPath, args: [file], cwd: process.cwd() })
    try {
      // Three writes, one newline at the very end: a decoder that assumed one
      // chunk is one frame would answer undefined here.
      await expect(client.request('split', {})).resolves.toEqual({ text: 'ABCD' })
    } finally {
      await client.dispose()
      unlinkSync(file)
      rmdirSync(dir)
    }
  })

  it('routes a notification to the handler without consuming the response', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-client-test-'))
    const file = join(dir, 'server.mjs')
    writeFileSync(file, READ_LINE_SERVER, 'utf8')
    const updates: string[] = []
    const client = new AcpClient(
      { command: process.execPath, args: [file], cwd: process.cwd() },
      { onSessionUpdate: (_sessionId, update) => updates.push(String(update.sessionUpdate)) },
    )
    try {
      const result = await client.request('notify-first', { sessionId: 's1' })
      expect(result).toEqual({ ok: true })
      expect(updates).toEqual(['agent_message_chunk'])
    } finally {
      await client.dispose()
      unlinkSync(file)
      rmdirSync(dir)
    }
  })

  it('rejects one response with its own code rather than killing the stream', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-client-test-'))
    const file = join(dir, 'server.mjs')
    writeFileSync(file, READ_LINE_SERVER, 'utf8')
    const client = new AcpClient({ command: process.execPath, args: [file], cwd: process.cwd() })
    try {
      await expect(client.request('boom', {})).rejects.toMatchObject({ code: -32000 })
      expect(client.alive).toBe(true)
    } finally {
      await client.dispose()
      unlinkSync(file)
      rmdirSync(dir)
    }
  })

  it('fails every pending request when the child exits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-client-test-'))
    const file = join(dir, 'server.mjs')
    writeFileSync(file, READ_LINE_SERVER, 'utf8')
    const client = new AcpClient({ command: process.execPath, args: [file], cwd: process.cwd() })
    try {
      const pending = client.request('die', {})
      await expect(pending).rejects.toBeInstanceOf(AcpError)
      expect(client.alive).toBe(false)
    } finally {
      await client.dispose()
      unlinkSync(file)
      rmdirSync(dir)
    }
  })

  it('isolates the child temporary directory and removes the owned empty directory on exit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-client-temp-test-'))
    const file = join(dir, 'server.mjs')
    writeFileSync(file, READ_LINE_SERVER, 'utf8')
    const client = new AcpClient({
      command: process.execPath,
      args: [file],
      cwd: process.cwd(),
      tempRoot: dir,
    })
    let environment: { tmp?: string; temp?: string; tmpdir?: string } = {}
    try {
      try {
        environment = await client.request('environment', {}) as typeof environment
      } finally {
        await client.dispose()
      }
      expect(environment.temp).toBeDefined()
      expect(environment.tmp).toBe(environment.temp)
      expect(environment.tmpdir).toBe(environment.temp)
      expect(environment.temp!.startsWith(dir)).toBe(true)
      // dispose() has observed the process exit, so the empty per-run directory
      // must already be gone. No recursive cleanup is involved.
      expect(existsSync(environment.temp!)).toBe(false)
    } finally {
      unlinkSync(file)
      try { rmdirSync(dir) } catch { /* Preserve a non-empty failed-test directory for diagnosis. */ }
    }
  })
})

describe('readAcpSessionCapabilities', () => {
  it('reads the official v1 load bit and object-gated lifecycle methods', () => {
    expect(readAcpSessionCapabilities({
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, close: {}, load: {} },
      },
    })).toEqual({ resume: true, close: true, load: true })
  })

  it('treats missing, null, false and scalar capabilities as unsupported', () => {
    expect(readAcpSessionCapabilities({})).toEqual({ resume: false, close: false, load: false })
    expect(readAcpSessionCapabilities({
      agentCapabilities: { loadSession: false, sessionCapabilities: { resume: null, close: false } },
    })).toEqual({ resume: false, close: false, load: false })
  })

  it('accepts a legacy nested load only with vendor evidence and no v1 override', () => {
    expect(readAcpSessionCapabilities({
      agentCapabilities: { sessionCapabilities: { load: {} } },
    }).load).toBe(false)
    expect(readAcpSessionCapabilities({
      agentCapabilities: { _meta: { antigravity: {} }, sessionCapabilities: { load: {} } },
    }).load).toBe(true)
    expect(readAcpSessionCapabilities({
      agentCapabilities: { _meta: { antigravity: {} }, loadSession: false, sessionCapabilities: { load: {} } },
    }).load).toBe(false)
  })

  it('reads the snake-case envelope published by the live server', () => {
    expect(readAcpSessionCapabilities({
      agent_capabilities: {
        load_session: true,
        session_capabilities: { resume: {}, close: {} },
      },
    })).toEqual({ resume: true, close: true, load: true })
  })
})

describe('supportsAcpSystemPromptAppend', () => {
  it('accepts only the explicit append capability', () => {
    expect(supportsAcpSystemPromptAppend({
      agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
    })).toBe(true)
    expect(supportsAcpSystemPromptAppend({
      agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: {} } } } },
    })).toBe(true)
    for (const append of [undefined, false, null, 'yes', 1]) {
      expect(supportsAcpSystemPromptAppend({
        agentCapabilities: { _meta: { antigravity: { systemPrompt: { append } } } },
      })).toBe(false)
    }
    expect(supportsAcpSystemPromptAppend({ agentCapabilities: { _meta: { antigravity: {} } } })).toBe(false)
  })
})
