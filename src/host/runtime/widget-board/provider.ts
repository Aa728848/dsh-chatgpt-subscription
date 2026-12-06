// All board contributions register under one handle so unloading removes them together; a board without capabilities must not lose data sources.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'
import {
  LINE_ACCOUNT_STRATEGY_CAPABILITY_ID,
  LINE_ACCOUNT_STRATEGY_INPUT_SCHEMA,
  LINE_ACCOUNT_SWITCH_CAPABILITY_ID,
  LINE_ACCOUNT_SWITCH_INPUT_SCHEMA,
  LINE_CARD_DATA_SOURCE_ID,
  LINE_CARD_SCHEMA,
  LINE_REFRESH_CAPABILITY_ID,
  LINE_REFRESH_INPUT_SCHEMA,
  WIDGET_BOARD_PROVIDER,
  type LineCardData,
} from './line-contracts.ts'
import {
  createLineRegistry,
  lineOfProps,
  type LineAccountQuotaClient,
  type LineAccountSource,
  type LineRegistry,
} from './line-registry.ts'

const PACKAGE_NAME = '@eddyskywalker/dsh-chatgpt-subscription'

const MAX_ROOT_WALK = 8

const WIDGET_DIRECTORY_NAME = 'widgets'

export interface WidgetBoardInstance {
  id: string
  widget: string
  props: Record<string, unknown>
}

export interface WidgetBoardDataSourceRegistration {
  apiVersion: number
  provider: string
  id: string
  read(instance: WidgetBoardInstance): unknown | Promise<unknown>
}

export interface WidgetBoardCapabilityRegistration {
  apiVersion: number
  provider: string
  id: string
  title?: { zh: string; en: string }
  description?: { zh: string; en: string }
  input?: Record<string, unknown>
  output?: Record<string, unknown>
  call(instance: WidgetBoardInstance, args: unknown, signal: AbortSignal): unknown | Promise<unknown>
}

export interface WidgetBoardHandle {
  readonly provider: string
  readonly widgets: readonly string[]
  register(registrations?: {
    dataSources?: WidgetBoardDataSourceRegistration[]
    capabilities?: WidgetBoardCapabilityRegistration[]
  }): () => void
  dispose(): Promise<void>
}

export interface WidgetBoardService {
  readonly apiVersion: number
  registerWidgetType(registration: {
    apiVersion: number
    provider: string
    directory: string
  }): Promise<WidgetBoardHandle>
  registerCapability?(registration: WidgetBoardCapabilityRegistration): () => void
}

export interface WidgetBoardScope {
  get(name: string): unknown
  logger: { warn(message: string): void }
  effect(callback: () => () => void, label?: string): void
}

export interface WidgetBoardContext {
  inject(names: string[], callback: (scope: WidgetBoardScope) => void): void
}

export interface WidgetBoardLineOptions {
  origin(): string
  pools: Readonly<Record<string, LineAccountSource | undefined>>
  fetchFn?: typeof fetch
  timeoutMs?: number
  accountQuotaClients?: Readonly<Record<string, LineAccountQuotaClient | undefined>>
}

export interface WidgetBoardProviderOptions {
  lines?: WidgetBoardLineOptions
  widgetsDirectory?: string
}

export function registerWidgetBoard(ctx: WidgetBoardContext, options: WidgetBoardProviderOptions): void {
  ctx.inject(['widgetBoard'], (scope) => {
    const service = scope.get('widgetBoard') as WidgetBoardService | undefined
    if (service === undefined || service === null) return
    // Read off the service, never a constant: the board accepts exactly ITS own
    // version, so this plugin can only pass through whatever it was handed.
    const apiVersion = service.apiVersion
    if (typeof apiVersion !== 'number' || !Number.isFinite(apiVersion) || apiVersion < 2) {
      scope.logger.warn(
        `[dsh-chatgpt-subscription] widget board provider skipped: the board reports apiVersion ${String(apiVersion)}, which this provider cannot serve (it needs a number >= 2).`,
      )
      return
    }
    if (typeof service.registerWidgetType !== 'function') {
      scope.logger.warn('[dsh-chatgpt-subscription] widget board provider skipped: the board service has no registerWidgetType.')
      return
    }
    scope.effect(() => {
      // Everything below is registered under ONE handle: dropping the handle is
      // what stops this provider leaving data sources and capabilities behind
      // that point at a plugin which is no longer loaded.
      let closed = false
      let handle: WidgetBoardHandle | undefined
      // Built once per registration: it holds no state of its own beyond the
      // injected mapping, so one instance serves every card and every action,
      // and dropping the handle is enough to stop it being reachable.
      const lines = options.lines === undefined ? undefined : createLineRegistry(options.lines)
      const publish = async (): Promise<void> => {
        const directory = options.widgetsDirectory ?? widgetsDirectory()
        if (directory === undefined) {
          scope.logger.warn(
            '[dsh-chatgpt-subscription] widget board provider skipped: this package\'s own package.json could not be found from '
            + 'the loaded module, so the widget directory is unknown.',
          )
          return
        }
        const registered = await service.registerWidgetType({
          apiVersion,
          provider: WIDGET_BOARD_PROVIDER,
          directory,
        })
        if (closed) {
          // Unloaded while the directory was being read: hand the registration
          // straight back instead of publishing into a plugin that is gone.
          await registered.dispose().catch(() => undefined)
          return
        }
        handle = registered
        // The handle owns everything registered through it, so its own
        // disposer is not kept separately: `handle.dispose()` releases the
        // directory, the data sources and the capabilities together.
        registered.register({
          dataSources: lineDataSources(apiVersion, lines),
          // A board from before capabilities reports no `registerCapability`;
          // registering them anyway would make that older board reject the
          // whole batch and cost the data sources too.
          ...(typeof service.registerCapability === 'function'
            ? { capabilities: lineCapabilities(apiVersion, lines) }
            : {}),
        })
      }
      void publish().catch((error: unknown) => {
        scope.logger.warn(
          `[dsh-chatgpt-subscription] widget board registration failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      })
      return () => {
        closed = true
        const current = handle
        handle = undefined
        if (current === undefined) return
        void current.dispose().catch(() => undefined)
      }
    }, 'dsh-chatgpt-subscription: widget board provider')
  })
}

export function widgetsDirectory(): string | undefined {
  const root = findPackageRoot(path.dirname(fileURLToPath(import.meta.url)))
  return root === undefined ? undefined : path.join(root, WIDGET_DIRECTORY_NAME)
}

function findPackageRoot(start: string): string | undefined {
  let directory = start
  for (let depth = 0; depth < MAX_ROOT_WALK; depth += 1) {
    try {
      const manifest = JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8')) as { name?: unknown }
      if (manifest.name === PACKAGE_NAME) return directory
    } catch {
      // No manifest here, or one this process cannot read: keep climbing.
    }
    const parent = path.dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return undefined
}

const ROTATION_STRATEGIES: readonly AccountRotationStrategy[] = ['sequential', 'round-robin', 'sticky']

function readAccountId(args: unknown): string {
  const record = typeof args === 'object' && args !== null ? args as Record<string, unknown> : {}
  const accountId = record.accountId
  if (typeof accountId !== 'string' || accountId.trim() === '') {
    throw new Error('切换账号需要 accountId 参数。 (Switching accounts needs a non-empty "accountId" argument.)')
  }
  return accountId
}

function readStrategy(args: unknown): AccountRotationStrategy {
  const record = typeof args === 'object' && args !== null ? args as Record<string, unknown> : {}
  const strategy = record.strategy
  const match = ROTATION_STRATEGIES.find((candidate) => candidate === strategy)
  if (match === undefined) {
    throw new Error(
      `轮换策略只能是 ${ROTATION_STRATEGIES.join(' / ')} 之一，收到的不是其中之一。 `
      + `(The rotation strategy must be one of ${ROTATION_STRATEGIES.join(', ')}.)`,
    )
  }
  return match
}

function lineDataSources(apiVersion: number, lines: LineRegistry | undefined): WidgetBoardDataSourceRegistration[] {
  if (lines === undefined) return []
  return [{
    apiVersion,
    provider: WIDGET_BOARD_PROVIDER,
    id: LINE_CARD_DATA_SOURCE_ID,
    // Each card states its own line, so one data source serves every line's
    // card without the board having to know how many lines exist.
    read: (instance) => lines.read(lineOfProps(instance.props)),
  }]
}

function lineCapabilities(apiVersion: number, lines: LineRegistry | undefined): WidgetBoardCapabilityRegistration[] {
  if (lines === undefined) return []
  return [
    {
      apiVersion,
      provider: WIDGET_BOARD_PROVIDER,
      id: LINE_REFRESH_CAPABILITY_ID,
      title: { zh: '刷新该线路额度', en: 'Refresh this line quota' },
      description: {
        zh: '先让这条线路自己向上游读一次额度，再把读到的结果作为整张卡交回。',
        en: 'Ask the line to read its quota upstream, then answer with the refreshed card.',
      },
      input: LINE_REFRESH_INPUT_SCHEMA,
      output: LINE_CARD_SCHEMA,
      call: (_instance, args, signal) => withLine(lines, args, (line) => lines.refresh(line, signal)),
    },
    {
      apiVersion,
      provider: WIDGET_BOARD_PROVIDER,
      id: LINE_ACCOUNT_SWITCH_CAPABILITY_ID,
      title: { zh: '切换线路账号', en: 'Switch line account' },
      description: {
        zh: '把这条线路号池里的某个账号设为主账号，之后的下一次请求就由它来发。',
        en: 'Pin one account of this line as the primary; the next request is spent on it.',
      },
      input: LINE_ACCOUNT_SWITCH_INPUT_SCHEMA,
      output: LINE_CARD_SCHEMA,
      call: (_instance, args, signal) => withLine(lines, args, (line) => lines.switchAccount(line, readAccountId(args), signal)),
    },
    {
      apiVersion,
      provider: WIDGET_BOARD_PROVIDER,
      id: LINE_ACCOUNT_STRATEGY_CAPABILITY_ID,
      title: { zh: '线路轮换策略', en: 'Line rotation strategy' },
      description: {
        zh: '改这条线路号池的选择策略：顺序、轮询或粘住当前账号。',
        en: 'Change how this line s pool picks its next account: sequential, round-robin or sticky.',
      },
      input: LINE_ACCOUNT_STRATEGY_INPUT_SCHEMA,
      output: LINE_CARD_SCHEMA,
      call: (_instance, args, signal) => withLine(lines, args, (line) => lines.changeStrategy(line, readStrategy(args), signal)),
    },
  ]
}

function readLine(args: unknown): string {
  const record = typeof args === 'object' && args !== null ? args as Record<string, unknown> : {}
  const line = record.line
  if (typeof line !== 'string' || line.trim() === '') {
    throw new Error('这条能力需要 line 参数，指明作用在哪条线路上。 (This capability needs a non-empty \"line\" argument.)')
  }
  return line.trim()
}

async function withLine(
  lines: LineRegistry,
  args: unknown,
  run: (line: string) => Promise<LineCardData>,
): Promise<LineCardData> {
  const line = readLine(args)
  if (!lines.ids().includes(line)) {
    throw new Error(
      '未知线路「' + line + '」：已知的是 ' + lines.ids().join(' / ') + '。'
      + ' (Unknown line; known lines: ' + lines.ids().join(', ') + '.)',
    )
  }
  return await run(line)
}
