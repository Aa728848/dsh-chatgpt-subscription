/**
 * The local MCP bridge: the one place where the ACP agent's tool calls become this harness's tool calls. WHY A BRIDGE AT ALL ACP gives an agent its own tools. That is fine for an editor, and wrong for a subscription line inside DSH: a
 * `write_file` performed by the agent process would bypass this harness's permission presets, its sandbox policy, its tool wrappers and its durable tool-result records. So the session is created with a loopback MCP server descriptor whose
 * catalogue is *this request's* tool schemas; the agent asks the bridge to call one, the bridge parks that request and surfaces it to the adapter as an ordinary DSH tool call, and the harness executes it. When the next generation arrives with
 * the result, the parked MCP request is answered with the real bytes (or `isError` for a denial). TRUST BOUNDARY The bridge is reachable by anything on this machine that learns its port and token, so both are minted per session: a fresh 256-bit
 * bearer token, bound to 127.0.0.1 only, `Host` validated, browser `Origin` refused, `POST /mcp` only, and a 1 MiB body cap. A caller that fails any of those is answered 403/413 and never reaches a tool.
 */

import { ToolReceipts, WAIT_DESCRIPTION, WAIT_GATEWAY_DESCRIPTION, WAIT_SCHEMA, WAIT_TOOL } from './receipts.ts'
import { createHash, randomBytes } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { asRecord } from '../../common/json-utils.ts'
import { bearerTokenMatches, isLoopbackAuthority } from '../../common/same-origin.ts'

/** One tool call the agent asked the bridge to perform, parked until DSH answers. */
export interface ParkedToolCall {
  /** Bridge-internal id, also the MCP request id that must be answered. */
  callId: string
  /** The DSH tool name (unmapped). */
  name: string
  /** Raw JSON argument text exactly as the agent produced it. */
  argumentsText: string
}

/** One inline image an MCP tool result hands back to the agent. */
export interface ToolCallImage {
  /** Media type of the bytes, as the store verified it. */
  mediaType: string
  /** Base64 payload, without a `data:` prefix. */
  data: string
}

/** What DSH produced for one parked call. */
export interface ToolCallOutcome {
  /** Text handed back to the agent. */
  text: string
  /**
   * Images the tool produced, handed back as MCP `image` content.
   *
   * A `read_image` result is pixels, not prose. Collapsing it to its text part
   * left the agent with an empty result and no way to tell "the tool ran and the
   * picture is attached" from "the tool returned nothing" - which read to users
   * as the model being unable to see images at all.
   */
  images?: readonly ToolCallImage[]
  /** True when the harness refused or the tool failed; the agent must see an error, not a blank success. */
  isError: boolean
}

/** MCP descriptor the ACP session receives. */
export interface BridgeDescriptor {
  name: string
  type: 'http'
  url: string
  headers: { name: string; value: string }[]
}

/** Largest body the bridge accepts; a tool result is bounded by the harness, an argument object is small. */
export const BRIDGE_MAX_BODY_BYTES = 1_048_576

/** Largest tool catalogue the bridge exposes. */
export const BRIDGE_MAX_TOOLS = 256

/** Largest single tool definition the bridge accepts. */
export const BRIDGE_MAX_TOOL_BYTES = 131_072

/** Largest number of calls that may be parked at once. */
export const BRIDGE_MAX_PENDING = 64

/** MCP server name advertised to the agent; the reference implementation's own clients key on it. */
export const BRIDGE_SERVER_NAME = 'dsh-bridge'

/** The only MCP tool advertised when agy accepts the out-of-budget system-prompt catalogue. */
export const GATEWAY_TOOL_NAME = 'dsh_call'

const GATEWAY_SCHEMA = {
  type: 'object',
  properties: {
    tool: { type: 'string', description: 'Exact DSH tool name from the session catalogue.' },
    arguments: { type: 'object', description: 'Arguments matching that tool\'s schema.' },
  },
  required: ['tool', 'arguments'],
  additionalProperties: false,
}

/**
 * One bridge, valid for exactly one ACP session and one tool catalogue.
 *
 * A bridge is not reusable across sessions: the catalogue is captured here, and
 * reusing it would let a stale schema reach the agent after the harness's tool
 * set changed.
 */
export class McpBridge {
  private server: http.Server | undefined
  // A shared ACP process can retain previous server registrations.
  private readonly serverName = BRIDGE_SERVER_NAME + '_' + randomBytes(4).toString('hex')

  get registeredName(): string | undefined {
    return this.closed ? undefined : this.descriptor?.name
  }

  private descriptor: BridgeDescriptor | undefined
  private readonly token = randomBytes(32).toString('base64url')
  private readonly exposed: ExposedTool[]
  private gateway = false
  receipts?: ToolReceipts

  get canUseReceipts(): boolean {
    return this.hasTools && !this.exposed.some(t => t.name === WAIT_TOOL || t.exposedName === WAIT_TOOL)
  }
  private readonly parked = new Map<string, ParkedToolCall>()
  private readonly waiters = new Set<() => void>()
  private onWork: (() => void) | undefined
  private suspended = false
  private lease = 0
  private closed = false


  constructor(tools: readonly ToolSchema[]) {
    this.exposed = exposeTools(tools)
  }

  /** Bind the loopback listener and return the descriptor an ACP session accepts. */
  async start(): Promise<BridgeDescriptor> {
    if (this.descriptor !== undefined) return this.descriptor
    const server = http.createServer((request, response) => {
      void this.handle(request, response)
    })
    this.server = server
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    const address = server.address() as AddressInfo
    this.descriptor = {
      name: this.serverName,
      type: 'http',
      url: `http://127.0.0.1:${address.port}/mcp`,
      headers: [{ name: 'Authorization', value: `Bearer ${this.token}` }],
    }
    return this.descriptor
  }

  get usesGateway(): boolean {
    return this.gateway
  }

  accepts(name: string): boolean {
    return this.gateway ? name === GATEWAY_TOOL_NAME : (!!this.receipts && name === WAIT_TOOL) || this.exposed.some(tool => tool.exposedName === name)
  }

  activate(wake: () => void): void {
    this.onWork = wake
    this.suspended = false
  }

  /** Reject late calls, including requests whose body was still arriving when the turn ended. */
  suspend(): void {
    this.suspended = true
    this.lease++
    this.receipts?.cancel()
    this.onWork = undefined
    this.parked.clear()
    for (const wake of [...this.waiters]) wake()
    this.rpcOutcomes.clear()
    for (const callId of this.pendingResponses.keys()) {
      this.settle(callId, { text: 'This DSH tool turn has ended.', isError: true })
    }
  }

  get hasTools(): boolean {
    return this.exposed.length > 0
  }

  selectGateway(supported: boolean, restoredGateway: boolean | undefined, budget: number): string | undefined {
    const catalogue = supported && this.hasTools && restoredGateway !== false ? this.cataloguePrompt(budget) : undefined
    if (restoredGateway && !catalogue) {
      throw new Error('The saved ACP gateway requires its original catalogue and systemPrompt.append support.')
    }
    this.gateway = catalogue !== undefined
    return catalogue
  }

  configureSystemPrompt(supported: boolean, restoredGateway?: boolean): Record<string, unknown> | undefined {
    const append = this.selectGateway(supported, restoredGateway, 128 * 1024)
    return append ? { _meta: { antigravity: { systemPrompt: { append } } } } : undefined
  }

  private cataloguePrompt(budget: number): string | undefined {
    const entries = [
      `Use the ${GATEWAY_TOOL_NAME} MCP tool for every DSH action. Pass the exact original tool name in "tool" and an object in "arguments". The following entries are the complete DSH catalogue; do not truncate or infer missing schemas.`,
    ]
    if (this.receipts) entries.push(WAIT_GATEWAY_DESCRIPTION)
    let used = Buffer.byteLength(entries.join('\n\n')) + 2
    for (const tool of this.exposed) {
      const entry = [
        `Tool: ${tool.name}`,
        `Description: ${tool.definition.description ?? ''}`,
        `Parameters:\n${JSON.stringify(tool.definition.parameters ?? {}, null, 2)}`,
      ].join('\n')
      used += Buffer.byteLength(entry) + 2
      if (used > budget) return undefined
      entries.push(entry)
    }
    return entries.join('\n\n')
  }

  /** Calls parked since the last read, in arrival order. */
  takeParked(): ParkedToolCall[] {
    if (this.parked.size === 0) return []
    const calls = [...this.parked.values()]
    this.parked.clear()
    return calls
  }

  /**
   * How many calls the harness has not picked up yet. Deliberately the *parked* set - calls the agent
   * has made that the harness has not taken yet - and not the responses still held open. The cap exists
   * to stop a runaway agent from piling up calls nobody has picked up; a call the harness already took
   * is one it answers by the next generation, and counting those as well would fire the cap during a
   * legitimate multi-step round.
   */
  get pendingCount(): number {
    return this.parked.size
  }

  /**
   * Resolve one parked call with what the harness produced.
   */
  settle(callId: string, outcome: ToolCallOutcome): boolean {
    const pending = this.pendingResponses.get(callId)
    if (pending === undefined) return false
    this.pendingResponses.delete(callId)
    pending(outcome)
    return true
  }

  /**
   * Wait until at least one call is parked or the bridge closes.
   */
  waitForWork(signal?: AbortSignal): Promise<boolean> {
    if (this.parked.size > 0) return Promise.resolve(true)
    if (this.closed || signal?.aborted) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      const wake = (): void => {
        cleanup()
        resolve(this.parked.size > 0)
      }
      const onAbort = (): void => {
        cleanup()
        resolve(false)
      }
      const cleanup = (): void => {
        this.waiters.delete(wake)
        signal?.removeEventListener('abort', onAbort)
      }
      this.waiters.add(wake)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** Close the listener and refuse every outstanding call. */
  async close(): Promise<void> {
    this.closed = true
    this.suspend()
    for (const wake of [...this.waiters]) wake()
    this.waiters.clear()
    const server = this.server
    this.server = undefined
    if (server === undefined) return
    await new Promise<void>((resolve) => {
      const deadline = setTimeout(() => server.closeAllConnections(), 1_000)
      deadline.unref()
      server.close(() => {
        clearTimeout(deadline)
        resolve()
      })
    })
  }

  /** Responses parked on their MCP request, keyed by call id. */
  hasPending(callId: string): boolean {
    return this.pendingResponses.has(callId)
  }

  private readonly pendingResponses = new Map<string, (outcome: ToolCallOutcome) => void>()
  /** In-flight and settled outcomes for this lease's MCP request ids, so a transport retry never runs the tool twice. */
  private readonly rpcOutcomes = new Map<string, Promise<ToolCallOutcome | undefined>>()

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'POST') {
      respond(response, 405, { error: 'Method not allowed.' })
      return
    }
    if (!this.authorized(request)) {
      respond(response, 403, { error: 'Forbidden.' })
      return
    }
    const lease = this.lease
    let size = 0
    const chunks: Buffer[] = []
    try {
      for await (const chunk of request) {
        const buffer = chunk as Buffer
        size += buffer.length
        if (size > BRIDGE_MAX_BODY_BYTES) {
          respond(response, 413, { error: 'Request body is too large.' })
          return
        }
        chunks.push(buffer)
      }
    } catch {
      respond(response, 400, { error: 'Request body could not be read.' })
      return
    }
    if (response.destroyed || response.writableEnded) return
    const text = Buffer.concat(chunks).toString('utf8')
    if (text === '') {
      respond(response, 202, undefined)
      return
    }
    let message: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object')
      message = parsed as Record<string, unknown>
    } catch {
      respond(response, 400, { error: 'Request body must be a JSON-RPC object.' })
      return
    }
    const id = message.id
    const method = typeof message.method === 'string' ? message.method : undefined
    if (id === undefined || id === null) {
      // A notification: `notifications/initialized`, `notifications/roots/list_changed`.
      respond(response, 202, undefined)
      return
    }
    if (method === undefined) {
      respond(response, 400, jsonRpcError(id, -32600, 'Missing method.'))
      return
    }
    if (method === 'tools/call') {
      if (this.closed || this.suspended || lease !== this.lease) {
        respond(response, 200, jsonRpcError(id, -32600, 'There is no active DSH tool turn.'))
        return
      }
      await this.handleToolCall(id, message.params, response)
      return
    }
    respond(response, 200, jsonRpcResult(id, this.answer(method)))
  }

  /** Answer the methods the agent asks before it can call anything. */
  private answer(method: string): unknown {
    switch (method) {
      case 'server/discover':
        return {
          protocolVersion: '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: this.serverName, version: '1.0.0' },
        }
      case 'initialize':
        return {
          protocolVersion: '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: this.serverName, version: '1.0.0' },
        }
      case 'tools/list':
        return {
          tools: this.gateway ? [{
            name: GATEWAY_TOOL_NAME,
            description: 'Call any DSH tool from the complete session catalogue by its original name.' + (this.receipts ? ' ' + WAIT_GATEWAY_DESCRIPTION : ''),
            inputSchema: GATEWAY_SCHEMA,
          }] : [...this.exposed.map((tool) => ({
            name: tool.exposedName,
            description: tool.exposedName === tool.name
              ? tool.definition.description
              : `${tool.definition.description ?? ''}${tool.definition.description ? '\n\n' : ''}DSH tool name: ${tool.name}`,
            inputSchema: tool.definition.parameters,
          })), ...(this.receipts ? [{ name: WAIT_TOOL, description: WAIT_DESCRIPTION, inputSchema: WAIT_SCHEMA }] : [])],
        }
      case 'ping':
        return {}
      default:
        return {}
    }
  }

  private async handleToolCall(id: unknown, params: unknown, response: ServerResponse): Promise<void> {
    if (response.destroyed || response.closed || response.writableEnded || response.socket?.destroyed) return
    const record = typeof params === 'object' && params !== null && !Array.isArray(params)
      ? params as Record<string, unknown>
      : {}
    const exposedName = typeof record.name === 'string' ? record.name : ''
    if (this.receipts) {
      const request = this.gateway ? asRecord(record.arguments) : record
      const lookup = this.gateway
        ? exposedName === GATEWAY_TOOL_NAME && request?.tool === WAIT_TOOL
        : exposedName === WAIT_TOOL
      if (lookup || this.receipts.outstanding) {
        const outcome = lookup ? await this.receipts.poll(request?.arguments, response, this.gateway) : this.receipts.blocked(this.gateway)
        this.sendOutcome(id, response, outcome)
        return
      }
    }
    let tool: ExposedTool | undefined
    let args: unknown
    if (this.gateway) {
      const request = typeof record.arguments === 'object' && record.arguments !== null && !Array.isArray(record.arguments)
        ? record.arguments as Record<string, unknown>
        : {}
      const originalName = typeof request.tool === 'string' ? request.tool : ''
      tool = exposedName === GATEWAY_TOOL_NAME
        ? this.exposed.find((entry) => entry.name === originalName)
        : undefined
      if (tool === undefined || typeof request.arguments !== 'object' || request.arguments === null || Array.isArray(request.arguments)) {
        const suggestion = suggestToolNames(originalName, this.exposed)
        const text = exposedName !== GATEWAY_TOOL_NAME
          ? `Unknown exposed tool: ${exposedName}. Use ${GATEWAY_TOOL_NAME}.`
          : tool === undefined
            ? `Unknown DSH tool: ${originalName}.${suggestion}`
            : `Invalid arguments for DSH tool ${originalName}: expected an object.`
        respond(response, 200, jsonRpcResult(id, { content: [{ type: 'text', text }], isError: true }))
        return
      }
      args = request.arguments
    } else {
      tool = this.exposed.find((entry) => entry.exposedName === exposedName)
      args = record.arguments
    }
    if (tool === undefined) {
      respond(response, 200, jsonRpcResult(id, {
        content: [{ type: 'text', text: `Unknown tool: ${exposedName}` }],
        isError: true,
      }))
      return
    }
    const rpcKey = typeof id === 'string' || typeof id === 'number' ? `${typeof id}:${String(id)}` : undefined
    if (rpcKey !== undefined) {
      const inFlight = this.rpcOutcomes.get(rpcKey)
      if (inFlight !== undefined) {
        const prior = await inFlight
        if (prior !== undefined) {
          this.sendOutcome(id, response, prior)
        } else {
          respond(response, 200, jsonRpcResult(id, {
            content: [{ type: 'text', text: 'Earlier call with this request ID did not confirm delivery. Check the original action before retrying; it was not run again.' }],
            isError: true,
          }))
        }
        return
      }
    }
    if (this.pendingResponses.size >= BRIDGE_MAX_PENDING) {
      respond(response, 200, jsonRpcResult(id, {
        content: [{ type: 'text', text: 'Too many pending tool calls; wait for the running ones to finish.' }],
        isError: true,
      }))
      return
    }
    const gate = Promise.withResolvers<ToolCallOutcome | undefined>()
    if (rpcKey !== undefined) {
      this.rpcOutcomes.set(rpcKey, gate.promise)
      while (this.rpcOutcomes.size > 512) {
        const oldest = this.rpcOutcomes.keys().next().value
        if (oldest === undefined || oldest === rpcKey) break
        this.rpcOutcomes.delete(oldest)
      }
    }
    const callId = `acp-${randomBytes(8).toString('hex')}`
    const argumentsText = typeof args === 'string' ? args : JSON.stringify(args ?? {})
    // Register before waking the consumer: an in-process tool can answer synchronously.
    const outcome = await new Promise<ToolCallOutcome | undefined>((resolve) => {
      const receipts = this.receipts
      const handoff = receipts && setTimeout(() => {
        if (response.destroyed || response.writableEnded || !this.pendingResponses.has(callId)) return
        response.off('close', disconnect)
        this.pendingResponses.set(callId, receipts.park(callId))
        resolve(receipts.pending(callId, this.gateway))
      }, 100_000)
      handoff?.unref()
      const disconnect = () => {
        clearTimeout(handoff)
        if (!this.pendingResponses.delete(callId)) return
        this.parked.delete(callId)
        resolve(undefined)
      }
      this.pendingResponses.set(callId, result => {
        clearTimeout(handoff)
        response.off('close', disconnect)
        resolve(result)
      })
      response.once('close', disconnect)
      this.parked.set(callId, { callId, name: tool.name, argumentsText })
      this.onWork?.()
      for (const wake of [...this.waiters]) wake()
      this.waiters.clear()
    })
    gate.resolve(outcome)
    if (outcome) this.sendOutcome(id, response, outcome)
  }

  private sendOutcome(id: unknown, response: ServerResponse, outcome: ToolCallOutcome) {
    if (response.destroyed || response.writableEnded) return
    const images = outcome.images ?? []
    // MCP carries a result as a list of content blocks, so an image result is a
    // text block plus the image blocks - never an empty list. A result with no
    // text at all still gets one, because an empty `content` array is what an
    // agent reports as "the tool returned nothing".
    const content: Record<string, unknown>[] = images.length > 0 && outcome.text === ''
      ? [{ type: 'text', text: '[tool result carried an image]' }]
      : [{ type: 'text', text: outcome.text }]
    for (const image of images) {
      content.push({ type: 'image', data: image.data, mimeType: image.mediaType })
    }
    respond(response, 200, jsonRpcResult(id, {
      content,
      ...(outcome.isError ? { isError: true } : {}),
    }))
  }

  private authorized(request: IncomingMessage): boolean {
    const host = request.headers.host
    if (typeof host !== 'string' || !isLoopbackAuthority(host)) return false
    const origin = request.headers.origin
    // A browser always states Origin; the agent's MCP client does not. Refusing a
    // stated origin is what keeps a web page from driving this port.
    if (typeof origin === 'string' && origin !== '') return false
    return bearerTokenMatches(request.headers.authorization, this.token)
  }
}

interface ExposedTool {
  name: string
  exposedName: string
  definition: ToolSchema
}

const EXPOSED_NAME_MAX = 40
const EXPOSED_NAME_PATTERN = /^[A-Za-z0-9_-]{1,40}$/

function nameDigest(name: string): string {
  return createHash('sha256').update(name).digest('hex').slice(0, 6)
}

function shortenedName(name: string): string {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name)
  let candidate = name
  if (mcp) {
    const server = mcp[1]!.replace(/^plugin_/, '')
    const repeated = /^(.+)_\1$/.exec(server)
    candidate = `${repeated?.[1] ?? server}__${mcp[2]}`
  }
  candidate = candidate.replace(/[^A-Za-z0-9_-]/g, '_') || 'dsh'
  return candidate.length <= EXPOSED_NAME_MAX
    ? candidate
    : `${candidate.slice(-(EXPOSED_NAME_MAX - 7))}_${nameDigest(name)}`
}

/** Keep names legal after agy adds its longest `mcp_dsh-bridge_<8 hex>_` prefix. */
function exposeTools(tools: readonly ToolSchema[]): ExposedTool[] {
  const eligible = tools
  const originalNames = new Set<string>()
  const budget = BRIDGE_MAX_TOOLS * BRIDGE_MAX_TOOL_BYTES
  let bytes = 0
  for (const definition of tools) {
    const key = definition.name
    if (typeof key !== 'string' || !key.trim() || originalNames.has(key)) {
      throw new Error(`Invalid or duplicate ACP tool name: ${String(key)}`)
    }
    originalNames.add(key)
    bytes += Buffer.byteLength(JSON.stringify(definition), 'utf8')
    if (bytes > budget) {
      throw new Error(`ACP tool catalogue exceeds ${budget} bytes at ${key}. Reduce the tool set before starting a session.`)
    }
  }
  const reserved = new Set(eligible.filter((tool) => EXPOSED_NAME_PATTERN.test(tool.name)).map((tool) => tool.name))
  const candidates = new Map(eligible.map((tool) => [tool, shortenedName(tool.name)]))
  const candidateCounts = new Map<string, number>()
  for (const definition of eligible) {
    if (EXPOSED_NAME_PATTERN.test(definition.name)) continue
    const candidate = candidates.get(definition)!
    candidateCounts.set(candidate, (candidateCounts.get(candidate) ?? 0) + 1)
  }
  const seen = new Set<string>()
  const exposed: ExposedTool[] = []
  for (const definition of eligible) {
    const candidate = candidates.get(definition)!
    const keepOriginal = EXPOSED_NAME_PATTERN.test(definition.name)
    let exposedName = keepOriginal
      ? definition.name
      : (candidateCounts.get(candidate)! > 1 || reserved.has(candidate))
        ? `${candidate.slice(-(EXPOSED_NAME_MAX - 7))}_${nameDigest(definition.name)}`
        : candidate
    let collision = 0
    while (seen.has(exposedName) || (!keepOriginal && reserved.has(exposedName))) {
      collision += 1
      const suffix = `_${collision}`
      exposedName = `${exposedName.slice(0, EXPOSED_NAME_MAX - suffix.length)}${suffix}`
    }
    seen.add(exposedName)
    exposed.push({ name: definition.name, exposedName, definition })
  }
  return exposed
}

function suggestToolNames(input: string, tools: readonly ExposedTool[]): string {
  if (input === '') return ''
  const candidates = tools.map((tool) => ({ name: tool.name, distance: editDistance(input.slice(0, 128), tool.name.slice(0, 128)) }))
    .filter((entry) => entry.distance <= Math.max(2, Math.floor(input.length / 3)))
    .sort((left, right) => left.distance - right.distance || left.name.localeCompare(right.name))
    .slice(0, 3)
  return candidates.length === 0 ? '' : ` Similar names: ${candidates.map((entry) => entry.name).join(', ')}.`
}

function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index)
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i]
    for (let j = 1; j <= right.length; j += 1) {
      current[j] = Math.min(
        current[j - 1]! + 1,
        previous[j]! + 1,
        previous[j - 1]! + (left[i - 1] === right[j - 1] ? 0 : 1),
      )
    }
    previous = current
  }
  return previous[right.length]!
}

function jsonRpcResult(id: unknown, result: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id, result }
}

function jsonRpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

function respond(response: ServerResponse, status: number, body: unknown): void {
  if (response.destroyed || response.closed || response.writableEnded || response.socket?.destroyed) return
  if (response.headersSent) {
    response.end()
    return
  }
  if (body === undefined) {
    response.writeHead(status)
    response.end()
    return
  }
  const payload = JSON.stringify(body)
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  response.end(payload)
}
