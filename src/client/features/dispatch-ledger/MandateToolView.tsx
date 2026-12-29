/** Dispatches (`subagent` / `subagent_fork`) rendered structurally: brief, run, route and boundary are separated from the prompt, and a `MANDATE_*` rejection stays visible. The slot replaces the whole row, so the result text and a raw-arguments toggle are drawn here to avoid losing evidence. */

import { useCallback, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import { zh, type DispatchLedgerLocaleKey } from './locales.ts'

export interface MandateContentBlock {
  readonly type?: string
  readonly text?: string
}

export interface MandateBlock {
  readonly callId?: string
  readonly phase?: 'preparing' | 'start' | 'result' | string
  readonly kind?: string
  readonly isError?: boolean
  readonly content?: readonly MandateContentBlock[]
  readonly argsRaw?: string
  readonly call?: { readonly name?: string; readonly argsRaw?: string } | null
  readonly args?: {
    readonly text?: (key: string) => unknown
    readonly complete?: (key: string) => boolean
  }
}

export interface MandateDisclosure {
  readonly expanded: boolean
  readonly toggle: () => void
}

export interface MandateToolViewProps {
  readonly callId?: string
  readonly toolName?: string
  readonly phase?: string
  readonly block?: MandateBlock
  readonly useDisclosure?: (() => MandateDisclosure) | undefined
  readonly accessory?: ReactNode
  readonly t?: ((key: DispatchLedgerLocaleKey) => string) | undefined
}

const MANDATE_FENCE = '```dsh-mandate-v2'

const FENCE_CLOSE = '```'

function fallbackTranslate(key: DispatchLedgerLocaleKey): string {
  return zh[key]
}

function firstLine(text: string): string {
  const nl = text.indexOf('\n')
  const head = nl === -1 ? text : text.slice(0, nl)
  return head.trim()
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asLines(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
}

export function mandateArgsOf(block: MandateBlock): Record<string, unknown> {
  for (const raw of [block.argsRaw, block.call?.argsRaw]) {
    if (typeof raw !== 'string' || raw === '') continue
    try {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
    }
  }
  const out: Record<string, unknown> = {}
  const readText = block.args?.text
  if (typeof readText === 'function') {
    const keys = ['prompt', 'description', 'provider', 'model', 'reasoning_effort'] as const
    for (const key of keys) {
      try {
        const value = readText.call(block.args, key)
        if (typeof value === 'string' && value !== '') out[key] = value
      } catch {
        // 未完成的转义序列：忽略这个字段即可。
      }
    }
  }
  return out
}

export interface ParsedDispatch {
  readonly header: Record<string, unknown> | null
  readonly body: string
  readonly rawPrompt: string
}

export function parseDispatchPrompt(prompt: string): ParsedDispatch {
  const trimmed = prompt.trimStart()
  if (!trimmed.startsWith(MANDATE_FENCE) || !trimmed.slice(MANDATE_FENCE.length).startsWith('\n')) {
    return { header: null, body: trimmed, rawPrompt: prompt }
  }
  const after = trimmed.slice(MANDATE_FENCE.length + 1)
  const close = after.indexOf('\n' + FENCE_CLOSE)
  if (close < 0) return { header: null, body: trimmed, rawPrompt: prompt }
  try {
    const header: unknown = JSON.parse(after.slice(0, close))
    if (typeof header !== 'object' || header === null || Array.isArray(header)) {
      return { header: null, body: trimmed, rawPrompt: prompt }
    }
    const body = after.slice(close + 1 + 3).replace(/^\n/, '')
    return { header: header as Record<string, unknown>, body, rawPrompt: prompt }
  } catch {
    return { header: null, body: trimmed, rawPrompt: prompt }
  }
}

export function mandateResultText(block: MandateBlock): string {
  return (block.content ?? []).map(entry => asText(entry.text)).join('\n').trim()
}

type MandateState = 'preparing' | 'running' | 'ok' | 'error'

function resolveState(phase: string | undefined, block: MandateBlock): MandateState {
  if (phase === 'preparing' || block.phase === 'preparing') return 'preparing'
  if (block.kind !== undefined || block.isError !== undefined || phase === 'result') {
    return block.isError === true ? 'error' : 'ok'
  }
  return 'running'
}

function useFallbackDisclosure(): MandateDisclosure {
  const [expanded, setExpanded] = useState(false)
  const toggle = useCallback(() => { setExpanded(prev => !prev) }, [])
  return { expanded, toggle }
}

function Chevron({ open }: { readonly open: boolean }): React.JSX.Element {
  return (
    <span className="dshc-mandate-caret" aria-hidden="true">{open ? '▾' : '▸'}</span>
  )
}

export function MandateToolView(props: MandateToolViewProps): React.JSX.Element {
  const block = props.block ?? {}
  const t = props.t ?? fallbackTranslate
  // Hook 顺序恒定：槽位环境恒传 useDisclosure，单测无槽位时走本地 state。
  const disclosureHook = props.useDisclosure ?? useFallbackDisclosure
  const { expanded, toggle } = disclosureHook()
  const [rawShown, setRawShown] = useState(false)

  const args = useMemo(() => mandateArgsOf(block), [block])
  const prompt = asText(args['prompt'])
  const parsed = useMemo(() => parseDispatchPrompt(prompt), [prompt])
  const result = useMemo(() => mandateResultText(block), [block])
  const state = resolveState(props.phase ?? block.phase, block)

  const header = parsed.header
  const brief = header === null ? '' : asText(header['brief_id'])
  const run = header === null ? '' : asText(header['run_id'])
  const idem = header === null ? '' : asText(header['idem'])
  const route = [asText(args['provider']), asText(args['model'])].filter(part => part !== '').join('/')
  const effort = asText(args['reasoning_effort'])
  const task = header === null ? [] : asLines(header['task'])
  const boundary = header === null ? [] : asLines(header['boundary'])
  const followup = header === null ? [] : asLines(header['followup'])
  const description = asText(args['description'])
  const body = parsed.body
  const isFork = (props.toolName ?? block.call?.name ?? '').includes('fork')

  const statusLabel = state === 'preparing'
    ? t('mandatePreparing')
    : state === 'running'
      ? t('mandateRunning')
      : state === 'error'
        ? t('mandateFailed')
        : t('mandateDone')
  const summary = state === 'error'
    ? firstLine(result)
    : (description !== '' ? description : firstLine(body))
  const expandable = state !== 'preparing' && (header !== null || body !== '' || result !== '')

  const onRowKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (!expandable || (event.key !== 'Enter' && event.key !== ' ')) return
    event.preventDefault()
    toggle()
  }, [expandable, toggle])

  return (
    <div
      className="dshc-mandate-root"
      data-tool={props.toolName ?? block.call?.name ?? 'subagent'}
      data-state={state}
    >
      <div className="dshc-mandate-header" data-has-accessory={props.accessory != null ? '' : undefined}>
        <div
          className="dshc-mandate-row"
          data-disclosure-row
          data-expandable={expandable ? 'true' : undefined}
          role={expandable ? 'button' : undefined}
          tabIndex={expandable ? 0 : undefined}
          aria-expanded={expandable ? expanded : undefined}
          aria-label={expandable ? (expanded ? t('mandateCollapse') : t('mandateExpand')) : undefined}
          onClick={expandable ? toggle : undefined}
          onKeyDown={expandable ? onRowKeyDown : undefined}
        >
          {expandable && <Chevron open={expanded} />}
          <span className="dshc-mandate-title">{isFork ? t('mandateTitleFork') : t('mandateTitle')}</span>
          {summary !== '' && <span className="dshc-mandate-summary">{summary}</span>}
          <span className="dshc-mandate-state" data-state={state}>{statusLabel}</span>
        </div>
        {props.accessory != null && <span className="dshc-mandate-accessory" data-disclosure-accessory="">{props.accessory}</span>}
      </div>

      {expandable && expanded && (
        <div className="dshc-mandate-body">
          {header === null ? (
            <p className="dshc-mandate-note">{t('mandateNoHeader')}</p>
          ) : (
            <>
              <div className="dshc-mandate-chips">
                {[[t('mandateBrief'), brief], [t('mandateRun'), run], [t('mandateIdem'), idem]]
                  .filter(([, value]) => value !== '')
                  .map(([label, value]) => (
                    <span className="dshc-mandate-chip" data-chip={label} key={label}>
                      <span className="dshc-mandate-label">{label}</span>{value}
                    </span>
                  ))}
                {route !== '' && (
                  <span className="dshc-mandate-chip" data-chip="route">
                    <span className="dshc-mandate-label">{t('mandateRoute')}</span>
                    {route}{effort === '' ? '' : ' · ' + effort}
                  </span>
                )}
              </div>
              {task.length > 0 && (
                <div className="dshc-mandate-field">
                  <span className="dshc-mandate-field-key">{t('mandateTask')}</span>
                  <ul className="dshc-mandate-list">
                    {task.map((entry, index) => <li key={'task-' + index}>{entry}</li>)}
                  </ul>
                </div>
              )}
              {boundary.length > 0 && (
                <div className="dshc-mandate-field">
                  <span className="dshc-mandate-field-key">{t('mandateBoundary')}</span>
                  <ul className="dshc-mandate-list">
                    {boundary.map((entry, index) => <li key={'boundary-' + index}>{entry}</li>)}
                  </ul>
                </div>
              )}
              {followup.length > 0 && (
                <div className="dshc-mandate-field">
                  <span className="dshc-mandate-field-key">{t('mandateFollowup')}</span>
                  <ul className="dshc-mandate-list">
                    {followup.map((entry, index) => <li key={'followup-' + index}>{entry}</li>)}
                  </ul>
                </div>
              )}
            </>
          )}
          {body !== '' && (
            <div className="dshc-mandate-field">
              <span className="dshc-mandate-field-key">{t('mandateBody')}</span>
              <p className="dshc-mandate-text">{body}</p>
            </div>
          )}
          {result !== '' && (
            <div className="dshc-mandate-field">
              <span className="dshc-mandate-field-key">{t('mandateResult')}</span>
              <p className="dshc-mandate-result" data-error={state === 'error' ? 'true' : undefined}>{result}</p>
            </div>
          )}
          {prompt !== '' && (
            <div>
              <button
                type="button"
                className="dshc-mandate-raw"
                data-role="raw-toggle"
                onClick={() => { setRawShown(prev => !prev) }}
              >
                {rawShown ? t('mandateRawHide') : t('mandateRawShow')}
              </button>
              {rawShown && <pre className="dshc-mandate-rawtext" data-role="raw-text">{prompt}</pre>}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
