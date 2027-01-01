/** Structured row for `list_subagent_models`: route routes by purpose instead of one long raw block. */

import { useCallback, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import { SUBAGENT_ROLE_IDS, type SubagentRole } from '../../../shared/contracts.ts'
import { zh, type SubagentLocaleKey } from './locales.ts'

export interface SubagentModelsBlockContent {
  readonly type?: string
  readonly text?: string
}

export interface SubagentModelsBlock {
  readonly callId?: string
  readonly phase?: string
  readonly kind?: string
  readonly isError?: boolean
  readonly content?: readonly SubagentModelsBlockContent[]
  readonly argsRaw?: string
  readonly call?: { readonly name?: string; readonly argsRaw?: string } | null
}

export interface SubagentModelsDisclosure {
  readonly expanded: boolean
  readonly toggle: () => void
}

export interface SubagentModelsToolViewProps {
  readonly callId?: string
  readonly toolName?: string
  readonly phase?: string
  readonly block?: SubagentModelsBlock
  readonly useDisclosure?: (() => SubagentModelsDisclosure) | undefined
  readonly accessory?: ReactNode
  readonly t?: ((key: SubagentLocaleKey) => string) | undefined
}

export interface SubagentModelsProviderInfo {
  readonly id: string
  readonly name: string
}

export interface SubagentModelsRouteRow {
  readonly provider: string
  readonly model: string
  readonly route: string
  readonly isDefault: boolean
  readonly unavailable: boolean
}

export interface SubagentModelsEffort {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly isDefault: boolean
}

export interface ParsedSubagentModelsOutput {
  readonly providers: readonly SubagentModelsProviderInfo[]
  readonly routes: readonly SubagentModelsRouteRow[]
  readonly roles: readonly (SubagentModelsRouteRow & { readonly role: SubagentRole })[]
  readonly fork: { readonly available: boolean; readonly tool: string } | null
  readonly efforts: readonly SubagentModelsEffort[]
  readonly hasEffortBlock: boolean
  readonly hasAllowlist: boolean
  readonly noGeneralRoutes: boolean
  readonly known: boolean
}

const ROLE_LABEL_KEYS: Record<SubagentRole, SubagentLocaleKey> = {
  executor: 'subagentRoleExecutor',
  uiux: 'subagentRoleUiux',
  architect: 'subagentRoleArchitect',
  optimizer: 'subagentRoleOptimizer',
  reviewer: 'subagentRoleReviewer',
}

const ROUTE_LINE = /^-\s+(.+?)\s+->\s+provider:\s+"([^"]+)",\s*model:\s+"([^"]+)"(.*)$/u

function parseEffort(line: string): SubagentModelsEffort | undefined {
  const separator = line.indexOf(' — ')
  if (separator < 0) return undefined
  let id = line.slice(0, separator).trim()
  const isDefault = id.endsWith(' (default)')
  if (isDefault) id = id.slice(0, -' (default)'.length).trim()
  const detail = line.slice(separator + 3).trim()
  const colon = detail.indexOf(': ')
  if (id === '') return undefined
  return {
    id,
    name: colon < 0 ? detail : detail.slice(0, colon),
    ...(colon < 0 ? {} : { description: detail.slice(colon + 2) }),
    isDefault,
  }
}

/**
 * Split the guard-enriched discovery text into its route groups. Unknown prose stays available as the raw toggle.
 */
export function parseSubagentModelsOutput(text: string): ParsedSubagentModelsOutput {
  const providers: SubagentModelsProviderInfo[] = []
  const routes: SubagentModelsRouteRow[] = []
  const roles: (SubagentModelsRouteRow & { readonly role: SubagentRole })[] = []
  const efforts: SubagentModelsEffort[] = []
  let fork: ParsedSubagentModelsOutput['fork'] = null
  let inEfforts = false
  let hasEffortBlock = false

  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trimEnd()
    if (line === 'Reasoning efforts:') {
      hasEffortBlock = true
      inEfforts = true
      continue
    }
    if (inEfforts) {
      if (line === '' || line.startsWith('Authorized child routes') || line.startsWith('Dispatch role routes')
        || line.startsWith('Same-route fork:') || line.startsWith('Reasoning effort:')) {
        inEfforts = false
      } else {
        if (line !== '(no advertised reasoning efforts)') {
          const effort = parseEffort(line)
          if (effort !== undefined) efforts.push(effort)
        }
        continue
      }
    }
    const routeMatch = ROUTE_LINE.exec(line)
    if (routeMatch !== null) {
      const label = routeMatch[1]!.trim()
      const provider = routeMatch[2]!
      const model = routeMatch[3]!
      const unavailable = routeMatch[4]!.includes('unavailable')
      const route = `${provider}/${model}`
      if ((SUBAGENT_ROLE_IDS as readonly string[]).includes(label)) {
        roles.push({ role: label as SubagentRole, provider, model, route, isDefault: false, unavailable })
      } else {
        routes.push({ provider, model, route, isDefault: false, unavailable })
      }
      continue
    }
    if (line.startsWith('Same-route fork:')) {
      const available = line.includes(' is available ')
      const quoted = /"([^"]+)"/u.exec(line)?.[1] ?? 'subagent_fork'
      fork = { available, tool: quoted }
      continue
    }
    if (line.includes(' — ') && !line.includes('->')) {
      const separator = line.indexOf(' — ')
      const left = line.slice(0, separator).trim()
      const right = line.slice(separator + 3).trim()
      if (left.includes('/') && !left.includes(' ')) continue
      if (!left.includes(' ') && left !== '') providers.push({ id: left, name: right })
    }
  }

  const defaultRoute = /authorized default ([^\s,]+)/u.exec(text)?.[1]
  const resolvedRoutes = routes.map(route => ({ ...route, isDefault: route.route === defaultRoute }))
  const hasAllowlist = text.includes('Authorized child routes for this Session')
  const noGeneralRoutes = text.includes('Authorized child routes for this Session: (none)')
    || text.includes('Generic child routes for this Session: (none)')
  const known = hasAllowlist || resolvedRoutes.length > 0 || roles.length > 0 || fork !== null || hasEffortBlock
    || text.includes('Dispatch role routes')
  return { providers, routes: resolvedRoutes, roles, fork, efforts, hasEffortBlock, hasAllowlist, noGeneralRoutes, known }
}

export function subagentModelsResultText(block: SubagentModelsBlock): string {
  return (block.content ?? []).map(entry => typeof entry.text === 'string' ? entry.text : '').join('\n').trim()
}

function fallbackTranslate(key: SubagentLocaleKey): string {
  return zh[key]
}

function firstLine(text: string): string {
  const newline = text.indexOf('\n')
  return (newline < 0 ? text : text.slice(0, newline)).trim()
}

function useFallbackDisclosure(): SubagentModelsDisclosure {
  const [expanded, setExpanded] = useState(false)
  const toggle = useCallback(() => { setExpanded(previous => !previous) }, [])
  return { expanded, toggle }
}

function Chevron({ open }: { readonly open: boolean }): React.JSX.Element {
  return <span className="dshc-subagent-models-caret" aria-hidden="true">{open ? '▾' : '▸'}</span>
}

function summaryOf(parsed: ParsedSubagentModelsOutput, t: (key: SubagentLocaleKey) => string): string {
  const parts: string[] = []
  if (parsed.routes.length > 0) parts.push(t('subagentModelsRouteCount').replace('{count}', String(parsed.routes.length)))
  if (parsed.roles.length > 0) parts.push(t('subagentModelsRoleCount').replace('{count}', String(parsed.roles.length)))
  if (parsed.fork?.available === true) parts.push(t('subagentModelsForkAvailable'))
  return parts.join(' · ')
}

export function SubagentModelsToolView(props: SubagentModelsToolViewProps): React.JSX.Element {
  const block = props.block ?? {}
  const t = props.t ?? fallbackTranslate
  const disclosureHook = props.useDisclosure ?? useFallbackDisclosure
  const { expanded, toggle } = disclosureHook()
  const text = useMemo(() => subagentModelsResultText(block), [block])
  const parsed = useMemo(() => parseSubagentModelsOutput(text), [text])
  const isError = block.isError === true
  const isDone = block.kind !== undefined || props.phase === 'result' || block.phase === 'result'
  const summary = isError ? firstLine(text) : summaryOf(parsed, t)
  const expandable = text !== ''

  const onRowKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (!expandable || (event.key !== 'Enter' && event.key !== ' ')) return
    event.preventDefault()
    toggle()
  }, [expandable, toggle])

  return (
    <div className="dshc-subagent-models-root" data-tool={props.toolName ?? 'list_subagent_models'} data-state={isError ? 'error' : isDone ? 'ok' : 'running'}>
      <div className="dshc-subagent-models-header" data-has-accessory={props.accessory != null ? '' : undefined}>
        <div
          className="dshc-subagent-models-row"
          data-disclosure-row
          data-expandable={expandable ? 'true' : undefined}
          role={expandable ? 'button' : undefined}
          tabIndex={expandable ? 0 : undefined}
          aria-expanded={expandable ? expanded : undefined}
          onClick={expandable ? toggle : undefined}
          onKeyDown={expandable ? onRowKeyDown : undefined}
        >
          {expandable && <Chevron open={expanded} />}
          <span className="dshc-subagent-models-title">{t('subagentModelsTitle')}</span>
          {summary !== '' && <span className="dshc-subagent-models-summary">{summary}</span>}
          <span className="dshc-subagent-models-state">{isError ? t('subagentModelsFailed') : isDone ? t('subagentModelsDone') : t('subagentModelsRunning')}</span>
        </div>
        {props.accessory != null && <span className="dshc-subagent-models-accessory" data-disclosure-accessory="">{props.accessory}</span>}
      </div>
      {expandable && expanded && (
        <div className="dshc-subagent-models-body">
          {!parsed.known ? (
            <pre className="dshc-subagent-models-raw-text" data-error={isError ? 'true' : undefined}>{text}</pre>
          ) : (
            <>
              {parsed.providers.length > 0 && (
                <div className="dshc-subagent-models-providers">
                  {parsed.providers.map(provider => (
                    <span className="dshc-subagent-models-provider" key={provider.id}>
                      <code>{provider.id}</code>
                      <span>{provider.name}</span>
                    </span>
                  ))}
                </div>
              )}
              {parsed.routes.length > 0 && (
                <section className="dshc-subagent-models-section">
                  <div className="dshc-subagent-models-section-head">
                    <span>{t('subagentModelsGeneral')}</span>
                    <span className="dshc-subagent-models-count">{parsed.routes.length}</span>
                  </div>
                  <ul className="dshc-subagent-models-route-list">
                    {parsed.routes.map(route => (
                      <li className="dshc-subagent-models-route-row" key={route.route}>
                        {route.isDefault && <span className="dshc-subagent-models-badge" data-tone="default">{t('subagentModelsDefault')}</span>}
                        <code className="dshc-subagent-models-route">{route.route}</code>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {parsed.noGeneralRoutes && <p className="dshc-subagent-models-hint">{t('subagentModelsNoGeneral')}</p>}
              {parsed.roles.length > 0 && (
                <section className="dshc-subagent-models-section">
                  <div className="dshc-subagent-models-section-head">
                    <span>{t('subagentModelsRoles')}</span>
                    <span className="dshc-subagent-models-count">{parsed.roles.length}</span>
                  </div>
                  <ul className="dshc-subagent-models-role-list">
                    {parsed.roles.map(row => (
                      <li className="dshc-subagent-models-role-row" data-unavailable={row.unavailable ? 'true' : undefined} key={row.role}>
                        <span className="dshc-subagent-models-role">{t(ROLE_LABEL_KEYS[row.role])}</span>
                        <code className="dshc-subagent-models-route">{row.route}</code>
                        {row.unavailable && <span className="dshc-subagent-models-badge" data-tone="warning">{t('subagentModelsUnavailable')}</span>}
                      </li>
                    ))}
                  </ul>
                  <p className="dshc-subagent-models-hint">{t('subagentModelsRoleHint')}</p>
                </section>
              )}
              {parsed.fork !== null && (
                <section className="dshc-subagent-models-section">
                  <div className="dshc-subagent-models-section-head">
                    <span>{t('subagentModelsFork')}</span>
                    <span className="dshc-subagent-models-badge" data-tone={parsed.fork.available ? 'success' : 'warning'}>
                      {parsed.fork.available ? t('subagentModelsAvailable') : t('subagentModelsUnavailable')}
                    </span>
                  </div>
                  <div className="dshc-subagent-models-fork-row">
                    <code className="dshc-subagent-models-route">{parsed.fork.tool}</code>
                    <span>{parsed.fork.available ? t('subagentModelsForkHint') : t('subagentModelsForkUnavailableHint')}</span>
                  </div>
                </section>
              )}
              {parsed.efforts.length > 0 && (
                <section className="dshc-subagent-models-section">
                  <div className="dshc-subagent-models-section-head">
                    <span>{t('subagentModelsReasoning')}</span>
                    <span className="dshc-subagent-models-count">{parsed.efforts.length}</span>
                  </div>
                  <div className="dshc-subagent-models-efforts">
                    {parsed.efforts.map(effort => (
                      <span className="dshc-subagent-models-effort" data-default={effort.isDefault ? 'true' : undefined} key={effort.id} title={effort.description}>
                        <code>{effort.id}</code>
                        <span>{effort.name}</span>
                      </span>
                    ))}
                  </div>
                </section>
              )}
              {parsed.routes.length === 0 && parsed.roles.length === 0 && parsed.fork === null && parsed.efforts.length === 0 && (
                <p className="dshc-subagent-models-hint">{text.includes('Dispatch role routes') ? t('subagentModelsRoleHint') : t('subagentModelsEmpty')}</p>
              )}
            </>
          )}
          <details className="dshc-subagent-models-raw">
            <summary>{t('subagentModelsRaw')}</summary>
            <pre className="dshc-subagent-models-raw-text" data-error={isError ? 'true' : undefined}>{text}</pre>
          </details>
        </div>
      )}
    </div>
  )
}
