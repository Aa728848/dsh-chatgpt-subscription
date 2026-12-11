/**
 * The local MCP bridge: the one place where the ACP agent's tool calls become this harness's tool calls. WHY A BRIDGE AT ALL ACP gives an agent its own tools. That is fine for an editor, and wrong for a subscription line inside DSH: a
 * `write_file` performed by the agent process would bypass this harness's permission presets, its sandbox policy, its tool wrappers and its durable tool-result records. So the session is created with a loopback MCP server descriptor whose
 * catalogue is *this request's* tool schemas; the agent asks the bridge to call one, the bridge parks that request and surfaces it to the adapter as an ordinary DSH tool call, and the harness executes it. When the next generation arrives with
 * the result, the parked MCP request is answered with the real bytes (or `isError` for a denial). TRUST BOUNDARY The bridge is reachable by anything on this machine that learns its port and token, so both are minted per session: a fresh 256-bit
 * bearer token, bound to 127.0.0.1 only, `Host` validated, browser `Origin` refused, `POST /mcp` only, and a 1 MiB body cap. A caller that fails any of those is answered 403/413 and never reaches a tool.
 */

import { createHash, randomBytes } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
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

/**
 * Longest name the bridge exposes for one tool.
 *
 * The agent does not use an MCP tool's name as it is. It builds `mcp_<server>_<tool>` - and, in a
 * process that already registered a different server under the same name, `mcp_<server>_<8 hex>_<tool>`.
 * Every session gets a new bridge at a new address, so every session after the first on a reused
 * process gets the longer form. The agent then silently drops each tool whose built name fails
 * `^[a-zA-Z0-9_-]{1,64}$` (`encountered invalid tool ... violates` in its log, nothing on the
 * protocol), so a tool name that is legal on its own can vanish, and mostly on a reused process.
 * The budget is what the longer prefix leaves of 64; scripts/probes/probe-antigravity-acp-tool-names
 * checks it against the installed agent.
 */
export const BRIDGE_MAX_EXPOSED_NAME = 64 - `mcp_${BRIDGE_SERVER_NAME}_00000000_`.length

/**
 * How the bridge presents the harness's tools.
 *
 * `native` declares every DSH tool as its own MCP tool. `gateway` declares one tool,
 * {@link BRIDGE_GATEWAY_TOOL}, and describes every DSH tool in the session's system prompt instead
 * (see {@link McpBridge.manual}). The official agent fits skills, workflows, subagents and MCP tools
 * into one customization budget (`customization-token-budget`, 20,000 tokens, most of it taken by
 * its own built-ins) and silently drops the largest MCP tools that do not fit - with a typical DSH
 * preset, `bash`, `edit`, `subagent`, `workflow` and a dozen more. One small gateway tool always fits,
 * and a system prompt is not part of that budget.
 */
export type BridgeToolMode = 'native' | 'gateway'

/** The one tool a gateway bridge declares. */
export const BRIDGE_GATEWAY_TOOL = 'dsh_call'

const GATEWAY_TOOL_DESCRIPTION = [
  'Call one DSH tool. Every DSH tool is reached through this tool:',
  'pass the exact tool name and that tool\'s arguments.',
  'The tools, with their descriptions and argument schemas, are listed in the system prompt under "DSH tools".',
].join(' ')

const GATEWAY_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    tool: { type: 'string', description: 'Exact name of the DSH tool, as listed under "DSH tools" in the system prompt.' },
    arguments: { type: 'object', description: 'The arguments for that tool, following its argument schema.' },
  },
  required: ['tool', 'arguments'],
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
  private descriptor: BridgeDescriptor | undefined
  private readonly token = randomBytes(32).toString('base64url')
  private readonly exposed: ExposedTool[]
  private readonly parked = new Map<string, ParkedToolCall>()
  private readonly waiters = new Set<() => void>()
  private closed = false
  private toolMode: BridgeToolMode

  constructor(tools: readonly ToolSchema[], mode: BridgeToolMode = 'native') {
    this.exposed = exposeTools(tools)
    this.toolMode = mode
  }

  /** How this bridge presents the tools; see {@link BridgeToolMode}. */
  get mode(): BridgeToolMode {
    return this.toolMode
  }

  /** How many DSH tools this bridge carries. */
  get toolCount(): number {
    return this.exposed.length
  }

  /**
   * Present the tools through the gateway. Only meaningful before the session that uses this bridge
   * is created: the agent lists the tools once, when the session opens.
   */
  useGateway(): void {
    this.toolMode = 'gateway'
  }

  /**
   * The system-prompt text a gateway bridge relies on: how to call {@link BRIDGE_GATEWAY_TOOL}, then
   * every DSH tool's name, full description and argument schema, unabridged.
   */
  manual(): string {
    const sections = this.exposed.map((tool) => [
      `## ${tool.name}`,
      tool.definition.description ?? '',
      `Arguments (JSON Schema): ${JSON.stringify(tool.definition.parameters ?? { type: 'object', properties: {} })}`,
    ].filter((line) => line !== '').join('\n'))
    return [
      '# DSH tools',
      [
        'You are working inside DSH, a coding harness. Its tools are not declared to you one by one:',
        `every one of them is reached through the single tool \`${BRIDGE_GATEWAY_TOOL}\` of the ${BRIDGE_SERVER_NAME} MCP server.`,
        `Call it as ${BRIDGE_GATEWAY_TOOL}({"tool": "<tool name>", "arguments": {...}}), with the exact tool name and that tool's arguments.`,
        'DSH runs the tool under its own permissions and returns its result as the result of the call.',
        'Each section below defines one tool you can call this way.',
      ].join(' '),
      ...sections,
    ].join('\n\n')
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
      name: BRIDGE_SERVER_NAME,
      type: 'http',
      url: `http://127.0.0.1:${address.port}/mcp`,
      headers: [{ name: 'Authorization', value: `Bearer ${this.token}` }],
    }
    return this.descriptor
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
    if (this.closed) return Promise.resolve(false)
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

  /**
   * Refuse every call the agent is still waiting on and forget the parked ones, keeping the listener
   * open. Used when this client interrupted the turn that made the calls: the agent stopped waiting
   * for them with that turn, while the session - and the tool list that points at this bridge - lives
   * on for the next prompt.
   */
  refuseOutstanding(text: string): void {
    this.parked.clear()
    for (const [callId, pending] of [...this.pendingResponses]) {
      this.pendingResponses.delete(callId)
      pending({ text, isError: true })
    }
  }

  /** Close the listener and refuse every outstanding call. */
  async close(): Promise<void> {
    this.closed = true
    for (const wake of [...this.waiters]) wake()
    this.waiters.clear()
    for (const [callId, pending] of [...this.pendingResponses]) {
      this.pendingResponses.delete(callId)
      pending({ text: 'The tool bridge was closed before the call was answered.', isError: true })
    }
    const server = this.server
    this.server = undefined
    if (server === undefined) return
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  /** Responses parked on their MCP request, keyed by call id. */
  private readonly pendingResponses = new Map<string, (outcome: ToolCallOutcome) => void>()

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'POST') {
      respond(response, 405, { error: 'Method not allowed.' })
      return
    }
    if (!this.authorized(request)) {
      respond(response, 403, { error: 'Forbidden.' })
      return
    }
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
          serverInfo: { name: BRIDGE_SERVER_NAME, version: '1.0.0' },
        }
      case 'initialize':
        return {
          protocolVersion: '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: BRIDGE_SERVER_NAME, version: '1.0.0' },
        }
      case 'tools/list':
        if (this.toolMode === 'gateway') {
          return { tools: [{ name: BRIDGE_GATEWAY_TOOL, description: GATEWAY_TOOL_DESCRIPTION, inputSchema: GATEWAY_TOOL_SCHEMA }] }
        }
        return {
          tools: this.exposed.map((tool) => ({
            name: tool.exposedName,
            description: exposedDescription(tool),
            inputSchema: tool.definition.parameters,
          })),
        }
      case 'ping':
        return {}
      default:
        return {}
    }
  }

  private async handleToolCall(id: unknown, params: unknown, response: ServerResponse): Promise<void> {
    const record = typeof params === 'object' && params !== null && !Array.isArray(params)
      ? params as Record<string, unknown>
      : {}
    const exposedName = typeof record.name === 'string' ? record.name : ''
    const resolved = this.toolMode === 'gateway'
      ? this.resolveGatewayCall(exposedName, record.arguments)
      : this.resolveNativeCall(exposedName, record.arguments)
    if ('refusal' in resolved) {
      respond(response, 200, jsonRpcResult(id, {
        content: [{ type: 'text', text: resolved.refusal }],
        isError: true,
      }))
      return
    }
    const { tool, argumentsText } = resolved
    if (this.parked.size >= BRIDGE_MAX_PENDING) {
      respond(response, 200, jsonRpcResult(id, {
        content: [{ type: 'text', text: 'Too many pending tool calls; wait for the running ones to finish.' }],
        isError: true,
      }))
      return
    }
    const callId = `acp-${randomBytes(8).toString('hex')}`
    this.parked.set(callId, { callId, name: tool.name, argumentsText })
    for (const wake of [...this.waiters]) wake()
    this.waiters.clear()
    // The MCP request stays open until the harness answers. `settle` is called from
    // the next generation's adapter run, so the agent's turn is genuinely paused
    // while the tool executes - not racing it.
    await new Promise<ToolCallOutcome>((resolve) => {
      this.pendingResponses.set(callId, resolve)
    }).then((outcome) => {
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
    })
  }

  /** A call to one declared tool: the tool is the one with that exposed name. */
  private resolveNativeCall(exposedName: string, args: unknown): ResolvedCall {
    const tool = this.exposed.find((entry) => entry.exposedName === exposedName)
    if (tool === undefined) return { refusal: `Unknown tool: ${exposedName}` }
    return { tool, argumentsText: typeof args === 'string' ? args : JSON.stringify(args ?? {}) }
  }

  /**
   * A call through the gateway: `{"tool": name, "arguments": {...}}`. The name is the DSH tool's own;
   * an exposed name is accepted too. Mistakes are answered at once, so the agent can correct the call
   * without a round trip through the harness.
   */
  private resolveGatewayCall(exposedName: string, args: unknown): ResolvedCall {
    if (exposedName !== BRIDGE_GATEWAY_TOOL) {
      return { refusal: `Unknown tool: ${exposedName}. Call DSH tools through ${BRIDGE_GATEWAY_TOOL}.` }
    }
    const call = parseJsonObject(args)
    const name = typeof call?.tool === 'string' ? call.tool.trim() : ''
    if (name === '') {
      return { refusal: `${BRIDGE_GATEWAY_TOOL} needs "tool": the exact name of a DSH tool listed under "DSH tools" in the system prompt.` }
    }
    const tool = this.exposed.find((entry) => entry.name === name)
      ?? this.exposed.find((entry) => entry.exposedName === name)
    if (tool === undefined) {
      const near = this.exposed
        .map((entry) => entry.name)
        .filter((candidate) => candidate.toLowerCase().includes(name.toLowerCase()) || name.toLowerCase().includes(candidate.toLowerCase()))
        .slice(0, 8)
      return {
        refusal: `Unknown DSH tool "${name}". Use a tool name listed under "DSH tools" in the system prompt.`
          + (near.length > 0 ? ` Close matches: ${near.join(', ')}.` : ''),
      }
    }
    const raw = call?.arguments
    const toolArgs = raw === undefined || raw === null ? {} : parseJsonObject(raw)
    if (toolArgs === undefined) {
      return { refusal: `${BRIDGE_GATEWAY_TOOL} needs "arguments" to be an object holding the arguments for ${tool.name}.` }
    }
    return { tool, argumentsText: JSON.stringify(toolArgs) }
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

/** One tool call the bridge accepted, or the reason it refused it. */
type ResolvedCall = { tool: ExposedTool; argumentsText: string } | { refusal: string }

/** An object, given as one or as JSON text; anything else is undefined. */
function parseJsonObject(value: unknown): Record<string, unknown> | undefined {
  let parsed = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value) as unknown
    } catch {
      return undefined
    }
  }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : undefined
}

/**
 * Map this request's tool schemas onto names the agent accepts. A DSH tool name that already fits keeps
 * its own name - the harness's tool names are what a user sees in a permission prompt, so renaming one
 * that did not need it would only make the record harder to read. Anything else gets the most readable
 * name that fits, see {@link exposedNameFor}; the description then carries the DSH name, because the
 * harness's instructions refer to tools by that name.
 */
function exposeTools(tools: readonly ToolSchema[]): ExposedTool[] {
  const admitted = tools.slice(0, BRIDGE_MAX_TOOLS).filter((definition) =>
    Buffer.byteLength(JSON.stringify(definition.parameters ?? {}), 'utf8') <= BRIDGE_MAX_TOOL_BYTES)
  const seen = new Set<string>()
  const names: Array<string | undefined> = admitted.map(() => undefined)
  // Names that need no change are claimed first, so a shortened name can never take one from its owner.
  admitted.forEach((definition, index) => {
    const name = definition.name
    if (name === '' || name.length > BRIDGE_MAX_EXPOSED_NAME || legalToolName(name) !== name || seen.has(name)) return
    seen.add(name)
    names[index] = name
  })
  admitted.forEach((definition, index) => {
    if (names[index] !== undefined) return
    const preferred = exposedNameFor(definition.name)
    let exposedName = preferred
    // A collision - two names that shorten alike, or a shortened name that is another tool's own -
    // is settled with a digest of the DSH name, which is unique where the readable part is not.
    for (let attempt = 0; seen.has(exposedName); attempt += 1) {
      exposedName = withDigest(preferred, attempt === 0 ? definition.name : `${definition.name}#${attempt}`)
    }
    seen.add(exposedName)
    names[index] = exposedName
  })
  return admitted.map((definition, index) => ({ name: definition.name, exposedName: names[index]!, definition }))
}

/** The characters an agent-side tool name may contain; everything else becomes `_`. */
function legalToolName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, '_')
}

/**
 * The name one DSH tool is exposed under: within {@link BRIDGE_MAX_EXPOSED_NAME}, legal, and as
 * readable as the budget allows.
 *
 * 1. The DSH name with illegal characters replaced, when it fits.
 * 2. For an MCP tool the harness forwards - `mcp__<server key>__<tool>`, where the key usually repeats
 *    the plugin name (`plugin_drawio_drawio`) - the key's last part and the tool: `drawio__create_diagram`.
 * 3. Otherwise the end of the name, which says what the tool does, plus a short digest of the full name.
 */
function exposedNameFor(name: string): string {
  const legal = legalToolName(name)
  if (legal !== '' && legal.length <= BRIDGE_MAX_EXPOSED_NAME) return legal
  const mcp = /^mcp__(.+?)__(.+)$/.exec(legal)
  if (mcp !== null) {
    const server = mcp[1]!.split('_').filter((part) => part !== '').at(-1)
    const short = server === undefined ? mcp[2]! : `${server}__${mcp[2]!}`
    if (short.length <= BRIDGE_MAX_EXPOSED_NAME) return short
  }
  return withDigest(legal, name)
}

/** `base`, shortened from the front to fit with `_<6 hex of seed>` behind it. */
function withDigest(base: string, seed: string): string {
  const digest = createHash('sha256').update(seed).digest('hex').slice(0, 6)
  const room = BRIDGE_MAX_EXPOSED_NAME - digest.length - 1
  const kept = (base.length > room ? base.slice(base.length - room) : base).replace(/^[_-]+/, '')
  return `${kept === '' ? 'dsh' : kept}_${digest}`
}

/** A renamed tool's description says which DSH tool it is. */
function exposedDescription(tool: ExposedTool): string {
  const description = tool.definition.description ?? ''
  if (tool.exposedName === tool.name) return description
  const note = `(DSH tool name: ${tool.name})`
  return description === '' ? note : `${description}\n\n${note}`
}

function jsonRpcResult(id: unknown, result: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id, result }
}

function jsonRpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

function respond(response: ServerResponse, status: number, body: unknown): void {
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
