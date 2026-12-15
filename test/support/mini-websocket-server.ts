import { createHash } from 'node:crypto'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'

/**
 * A minimal RFC 6455 server for transport tests: text frames, fragmentation, ping and close.
 * No extension is negotiated, so clients send plain (uncompressed) frames.
 */
const ACCEPT_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export interface MiniSocket {
  readonly index: number
  readonly headers: IncomingHttpHeaders
  readonly messages: string[]
  send(text: string): void
  sendJson(value: unknown): void
  /** A close handshake with this code. */
  close(code?: number, reason?: string): void
  /** Drop the TCP connection without a close frame. */
  destroy(): void
  readonly closed: boolean
}

export interface MiniWebSocketServer {
  readonly url: string
  readonly sockets: MiniSocket[]
  onMessage: (socket: MiniSocket, text: string) => void
  /** Answer the next upgrades with this HTTP status instead of 101; null accepts again. */
  rejectUpgrades(status: number | null): void
  /** Extra headers on the 101 response. */
  upgradeHeaders: Record<string, string>
  close(): Promise<void>
}

export async function startMiniWebSocketServer(): Promise<MiniWebSocketServer> {
  const sockets: MiniSocket[] = []
  const raw = new Set<Duplex>()
  let rejectStatus: number | null = null
  const state: MiniWebSocketServer = {
    url: '',
    sockets,
    onMessage: () => undefined,
    rejectUpgrades(status) { rejectStatus = status },
    upgradeHeaders: {},
    async close() {
      for (const socket of raw) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
  const server = createServer((_request, response) => {
    response.statusCode = 404
    response.end()
  })
  server.on('upgrade', (request, socket: Duplex, head: Buffer) => {
    raw.add(socket)
    socket.on('close', () => raw.delete(socket))
    if (rejectStatus !== null) {
      socket.end(`HTTP/1.1 ${rejectStatus} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      return
    }
    const key = String(request.headers['sec-websocket-key'] ?? '')
    const accept = createHash('sha1').update(key + ACCEPT_GUID).digest('base64')
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      ...Object.entries(state.upgradeHeaders).map(([name, value]) => `${name}: ${value}`),
      '',
      '',
    ].join('\r\n'))
    let closed = false
    const mini: MiniSocket = {
      index: sockets.length,
      headers: request.headers,
      messages: [],
      send(text) {
        if (!closed) socket.write(frame(0x1, Buffer.from(text)))
      },
      sendJson(value) {
        mini.send(JSON.stringify(value))
      },
      close(code = 1000, reason = '') {
        if (closed) return
        closed = true
        const payload = Buffer.alloc(2 + Buffer.byteLength(reason))
        payload.writeUInt16BE(code, 0)
        payload.write(reason, 2)
        socket.end(frame(0x8, payload))
      },
      destroy() {
        closed = true
        socket.destroy()
      },
      get closed() { return closed },
    }
    sockets.push(mini)
    socket.on('close', () => { closed = true })
    let buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0)
    let fragments: Buffer[] = []
    const drain = (): void => {
      while (true) {
        const parsed = readFrame(buffer)
        if (parsed === null) return
        buffer = buffer.subarray(parsed.length)
        if (parsed.opcode === 0x8) {
          if (!closed) {
            closed = true
            socket.end(frame(0x8, parsed.payload.subarray(0, 2)))
          }
          return
        }
        if (parsed.opcode === 0x9) {
          socket.write(frame(0xA, parsed.payload))
          continue
        }
        if (parsed.opcode === 0x1 || parsed.opcode === 0x0) {
          fragments.push(parsed.payload)
          if (!parsed.fin) continue
          const text = Buffer.concat(fragments).toString('utf8')
          fragments = []
          mini.messages.push(text)
          state.onMessage(mini, text)
        }
      }
    }
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      drain()
    })
    if (buffer.length > 0) drain()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as AddressInfo
  ;(state as { url: string }).url = `ws://127.0.0.1:${port}/backend-api/codex/responses`
  return state
}

function frame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length
  let header: Buffer
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length])
  } else if (length < 65_536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  return Buffer.concat([header, payload])
}

function readFrame(buffer: Buffer): { fin: boolean; opcode: number; payload: Buffer; length: number } | null {
  if (buffer.length < 2) return null
  const fin = (buffer[0]! & 0x80) !== 0
  const opcode = buffer[0]! & 0x0f
  const masked = (buffer[1]! & 0x80) !== 0
  let length = buffer[1]! & 0x7f
  let offset = 2
  if (length === 126) {
    if (buffer.length < 4) return null
    length = buffer.readUInt16BE(2)
    offset = 4
  } else if (length === 127) {
    if (buffer.length < 10) return null
    length = Number(buffer.readBigUInt64BE(2))
    offset = 10
  }
  const maskBytes = masked ? 4 : 0
  if (buffer.length < offset + maskBytes + length) return null
  const mask = masked ? buffer.subarray(offset, offset + 4) : null
  offset += maskBytes
  const payload = Buffer.from(buffer.subarray(offset, offset + length))
  if (mask !== null) for (let index = 0; index < payload.length; index += 1) payload[index]! ^= mask[index % 4]!
  return { fin, opcode, payload, length: offset + length }
}
