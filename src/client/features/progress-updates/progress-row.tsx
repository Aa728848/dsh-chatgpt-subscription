/** One progress line in the transcript: status dot, title and collapsible body; the sidebar panel is its aggregate. `block` phase decides arg parsing: preparing prefix, start with argsRaw, settled with kind/isError. Props are narrowed to the fields this view reads so it can render without ui-tool's slot types. */

import { useState, type CSSProperties, type ReactNode } from 'react'
import type { ProgressUpdate } from './contracts.ts'
import { MarkdownLite } from './markdown-lite.tsx'
import { fallbackTranslate, type CopySeat } from './updates-panel.tsx'

export interface ProgressRowBlock {
  callId?: string
  name?: string
  args?: {
    text?: (key: string) => string | undefined
  }
  argsRaw?: string
  kind?: string
  isError?: boolean
}

const DOT_COLORS = {
  running: 'var(--dsw-alias-brand-primary, #4d6bfe)',
  done: 'var(--dsw-alias-state-success-primary, #2ba471)',
  error: 'var(--dsw-alias-state-error-primary, #d54941)',
} as const

export type ProgressRowState = keyof typeof DOT_COLORS

const STATE_KEYS: Record<ProgressRowState, string> = {
  running: 'rowRunning',
  done: 'rowDone',
  error: 'rowError',
}

/** Match the official tool row's 13px so one timeline does not show two type sizes. */
const rowStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '6px',
  width: '100%',
  fontSize: '13px',
  color: 'var(--dsw-alias-label-primary, #1f2329)',
}

/** Match the official tool row's measured 36px min-height and 6px padding; without them progress rows look cramped. `minHeight` lets wrapped titles grow. */
const headerStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '8px',
  width: '100%',
  minHeight: '36px',
  padding: '6px 0',
  border: '0',
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
  textAlign: 'left',
  cursor: 'pointer',
}

const titleStyle: CSSProperties = {
  flex: '1 1 auto',
  minWidth: '0',
  fontSize: '13px',
  fontWeight: 500,
  lineHeight: '16px',
  overflowWrap: 'anywhere',
}

const stateStyle: CSSProperties = {
  flex: '0 0 auto',
  fontSize: '11px',
  lineHeight: '1.5',
  color: 'var(--dsw-alias-label-tertiary, #8a9099)',
}

/** Body matches the title size; MarkdownLite decides line breaks so transcript and panel render alike. */
const messageStyle: CSSProperties = {
  overflowWrap: 'anywhere',
  margin: '0',
  fontSize: '13px',
  lineHeight: '1.6',
  color: 'var(--dsw-alias-label-secondary, #5b6270)',
}

function isSettled(block: ProgressRowBlock): boolean {
  return block.kind !== undefined
}

function argOf(block: ProgressRowBlock, key: string): string | undefined {
  const read = block.args?.text
  if (typeof read === 'function') {
    try {
      const value = read.call(block.args, key)
      if (typeof value === 'string') return value
    } catch {
      // The streaming prefix view failed mid-parse: fall back to argsRaw rather than break the view.
    }
  }
  if (typeof block.argsRaw !== 'string' || block.argsRaw.trim() === '') return undefined
  try {
    const parsed: unknown = JSON.parse(block.argsRaw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const value = (parsed as Record<string, unknown>)[key]
    return typeof value === 'string' ? value : undefined
  } catch {
    return undefined
  }
}

export function progressOfBlock(block: ProgressRowBlock): Pick<ProgressUpdate, 'title' | 'message'> {
  const message = argOf(block, 'message') ?? ''
  const title = argOf(block, 'title')
  return {
    message,
    ...(title === undefined || title.trim() === '' ? {} : { title: title.trim() }),
  }
}

/** Only the fields this view reads; injected framework extras are absorbed structurally. */
export type ProgressRowProps = {
  block: ProgressRowBlock
} & CopySeat

export function ProgressRow({ block, t }: ProgressRowProps): ReactNode {
  const translate = (key: string): string =>
    t === undefined ? fallbackTranslate(key) : t(key as Parameters<NonNullable<ProgressRowProps['t']>>[0])
  const settled = isSettled(block)
  const state: ProgressRowState = settled ? (block.isError === true ? 'error' : 'done') : 'running'
  const { title, message } = progressOfBlock(block)
  const heading = title ?? message.split('\n').find((line) => line.trim() !== '') ?? translate('rowPending')
  const [expanded, setExpanded] = useState(false)
  const label = translate(expanded ? 'rowCollapse' : 'rowExpand')

  return (
    <div data-dsh-plugin="progress-updates" data-dsh-part="progress-row" data-state={state} style={rowStyle}>
      <button
        type="button"
        data-dsh-part="progress-row-header"
        aria-expanded={expanded}
        aria-label={label}
        title={label}
        style={headerStyle}
        onClick={() => { setExpanded((open) => !open) }}
      >
        <span
          aria-hidden="true"
          data-dsh-part="progress-row-dot"
          style={{ flex: '0 0 auto', width: '6px', height: '6px', borderRadius: '50%', background: DOT_COLORS[state] }}
        />
        <span data-dsh-part="progress-row-title" style={titleStyle}>{heading}</span>
        <span data-dsh-part="progress-row-state" style={stateStyle}>{translate(STATE_KEYS[state])}</span>
      </button>
      {expanded && message !== '' && (
        <div data-dsh-part="progress-row-message" style={messageStyle}>
          <MarkdownLite text={message} />
        </div>
      )}
    </div>
  )
}
