/** `code_run` 语法高亮工具行：对齐宿主 `run_code` 的标题、源码、输出与三阶段呈现。子调用由外层 `ToolCallTree` 挂载；源码与结果分别渲染，不画空卡片。 */

import { Fragment, useCallback, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import { zh, type LocaleKey } from '../../providers/codex-chatgpt/locales.ts'
import type { ImageLoader } from '../../providers/codex-chatgpt/CodexImageToolView.tsx'
import { extractCodeRunPreviewImages, supportsInlinePreviewImages } from './code-run-images.ts'
import { SHIKI_TOKEN_COLORS, tokenizeCodeLines, type CodeLanguage } from './highlight.ts'
import { formatCodeRunActivityTitle, type CodeRunSubCallActivity } from './sub-call-activity.ts'

export interface CodeRunBlockContent {
  readonly type?: string
  readonly text?: string
  readonly attachment?: unknown
}

export interface CodeRunSubCall {
  readonly name?: string
  readonly isError?: boolean
  readonly content?: readonly CodeRunBlockContent[]
  readonly meta?: unknown
  readonly call?: { readonly name?: string } | null
  readonly subCalls?: readonly CodeRunSubCall[]
}

export interface CodeRunBlock {
  readonly callId?: string
  readonly phase?: 'preparing' | 'start' | string
  readonly kind?: string
  readonly isError?: boolean
  readonly error?: {
    readonly name?: string
    readonly code?: string
    readonly reason?: unknown
  }
  readonly content?: readonly CodeRunBlockContent[]
  readonly argsRaw?: string
  readonly call?: {
    readonly name?: string
    readonly argsRaw?: string
  } | null
  readonly args?: {
    readonly text?: (key: string) => unknown
    readonly complete?: (key: string) => boolean
  }
  readonly meta?: unknown
  readonly subCalls?: readonly CodeRunSubCall[]
}

export interface CodeRunDisclosure {
  readonly expanded: boolean
  readonly toggle: () => void
}

export type CodeRunFactorySlotRenderer = (
  name: string,
  props: Record<string, unknown>,
) => ReactNode

export interface CodeRunToolViewProps {
  readonly callId?: string
  readonly toolName?: string
  readonly phase?: 'preparing' | 'start' | 'result' | string
  readonly block: CodeRunBlock
  readonly useDisclosure?: (() => CodeRunDisclosure) | undefined
  readonly useSubCalls?: ((callId: string | undefined) => readonly string[]) | undefined
  readonly useProgramCallsOpen?: (() => boolean) | undefined
  readonly inspect?: (() => void) | undefined
  readonly accessory?: ReactNode
  readonly renderFactorySlot?: CodeRunFactorySlotRenderer | undefined
  readonly loadImage?: ImageLoader | undefined
  readonly fallbackLoadImage?: ImageLoader | undefined
  readonly supportsInlineImages?: boolean | undefined
  readonly t?: ((key: LocaleKey) => string) | undefined
}

type RowState = 'preparing' | 'running' | 'ok' | 'error' | 'stopped'

function fallbackTranslate(key: LocaleKey): string {
  return (zh as Record<string, string>)[key] ?? key
}

function firstLine(text: string): string {
  const nl = text.indexOf('\n')
  return nl === -1 ? text : text.slice(0, nl)
}

function rawArgsOf(block: CodeRunBlock): string | undefined {
  if (typeof block.argsRaw === 'string' && block.argsRaw !== '') return block.argsRaw
  if (typeof block.call?.argsRaw === 'string' && block.call.argsRaw !== '') return block.call.argsRaw
  return undefined
}

function parseArgsObject(raw: string | undefined): Record<string, unknown> | undefined {
  if (raw === undefined || raw === '') return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return undefined
  } catch {
    return undefined
  }
}

export function extractCodeRunArgs(block: CodeRunBlock): {
  code: string | null
  description: string
  rawFallback: string | null
} {
  let streamCode: string | undefined
  let streamDesc: string | undefined
  const readText = block.args?.text
  if (typeof readText === 'function') {
    try {
      const c = readText.call(block.args, 'code')
      if (typeof c === 'string' && c !== '') streamCode = c
    } catch {
      // ignore incomplete stream escape
    }
    try {
      const d = readText.call(block.args, 'description')
      if (typeof d === 'string' && d !== '') streamDesc = d
    } catch {
      // ignore incomplete stream escape
    }
  }

  const raw = rawArgsOf(block)
  const parsed = parseArgsObject(raw)
  const jsonCode = typeof parsed?.['code'] === 'string' && parsed['code'] !== '' ? parsed['code'] : undefined
  const jsonDesc = typeof parsed?.['description'] === 'string' && parsed['description'] !== '' ? parsed['description'] : undefined

  const code = jsonCode ?? streamCode ?? null
  const description = firstLine(jsonDesc ?? streamDesc ?? '')
  const rawFallback = code === null && raw !== undefined ? raw : null
  return { code, description, rawFallback }
}

export function flattenCodeRunOutput(block: CodeRunBlock): string | null {
  if (block.kind === undefined) return null
  const parts: string[] = []
  for (const item of block.content ?? []) {
    if (item.type === 'text' && typeof item.text === 'string') {
      parts.push(item.text)
    } else {
      try {
        parts.push(JSON.stringify(item, null, 2))
      } catch {
        parts.push(String(item))
      }
    }
  }
  if (parts.length === 0 && block.error !== undefined) {
    const errName = block.error.name ?? 'Error'
    const errCode = block.error.code ?? 'UNKNOWN'
    parts.push(`${errName}: ${errCode}`)
  }
  const joined = parts.reduce(
    (text, part, index) => text + (index === 0 || text.endsWith('\n') ? '' : '\n') + part,
    '',
  )
  return joined === '' ? null : joined
}

function resolveLanguage(meta: unknown): CodeLanguage {
  if (typeof meta === 'object' && meta !== null && !Array.isArray(meta)) {
    const lang = (meta as Record<string, unknown>)['language']
    if (lang === 'python') return 'python'
  }
  return 'typescript'
}

function resolveState(phase: string | undefined, block: CodeRunBlock): RowState {
  const done = block.kind !== undefined || phase === 'result'
  if (!done) {
    return block.phase === 'preparing' || phase === 'preparing' ? 'preparing' : 'running'
  }
  if (block.error?.code === 'interrupted') return 'stopped'
  const stopped = typeof block.meta === 'object' && block.meta !== null && !Array.isArray(block.meta)
    && (block.meta as Record<string, unknown>)['stopped'] === true
  if (block.isError === true || stopped) return 'error'
  return 'ok'
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fall back to execCommand below.
  }
  if (typeof document === 'undefined') return false
  try {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.setAttribute('readonly', 'true')
    textarea.style.position = 'fixed'
    textarea.style.opacity = '0'
    document.body.appendChild(textarea)
    textarea.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(textarea)
    return ok
  } catch {
    return false
  }
}

function useFallbackDisclosure(): CodeRunDisclosure {
  const [expanded, setExpanded] = useState(false)
  const toggle = useCallback(() => { setExpanded((prev) => !prev) }, [])
  return { expanded, toggle }
}

function useEmptySubCalls(): readonly string[] {
  return EMPTY_SUBCALL_NAMES
}

function useFalseFlag(): boolean {
  return false
}

const EMPTY_SUBCALL_NAMES: readonly string[] = Object.freeze([])

function subCallNamesFromBlock(block: CodeRunBlock): readonly string[] {
  if (!Array.isArray(block.subCalls) || block.subCalls.length === 0) return EMPTY_SUBCALL_NAMES
  const names: string[] = []
  for (const child of block.subCalls) {
    const name = typeof child?.name === 'string'
      ? child.name
      : (typeof child?.call?.name === 'string' ? child.call.name : '')
    if (name.length > 0) names.push(name)
  }
  return names.length === 0 ? EMPTY_SUBCALL_NAMES : names
}

export function CodeRunToolView(props: CodeRunToolViewProps): React.JSX.Element {
  const { block, phase, inspect, useDisclosure, useSubCalls, useProgramCallsOpen } = props
  const t = props.t ?? fallbackTranslate
  // Hook 调用顺序保持稳定：槽位环境恒传对应 hook，单测无槽位时恒走本地兜底。
  const disclosureHook = useDisclosure ?? useFallbackDisclosure
  const { expanded, toggle } = disclosureHook()
  const subCallsHook = useSubCalls ?? useEmptySubCalls
  const observedSubCalls = subCallsHook(props.callId ?? block.callId)
  const programCallsOpenHook = useProgramCallsOpen ?? useFalseFlag
  const programCallsOpen = programCallsOpenHook()
  const [wrapped, setWrapped] = useState(true)
  const [copied, setCopied] = useState(false)

  const state = resolveState(phase, block)
  const { code, description, rawFallback } = useMemo(() => extractCodeRunArgs(block), [block])
  const outputText = useMemo(() => flattenCodeRunOutput(block), [block])
  const language = useMemo(() => resolveLanguage(block.meta), [block.meta])
  const blockSubCalls = useMemo(() => subCallNamesFromBlock(block), [block])
  const subCallNames = blockSubCalls.length > 0 ? blockSubCalls : observedSubCalls
  const activityHeader = useMemo(() => formatCodeRunActivityTitle(subCallNames, t), [subCallNames, t])
  const activityIcon = activityHeader.activity === undefined
    ? <ProgramGlyphIcon />
    : <ActivityGlyph activity={activityHeader.activity} />

  const sourceText = code ?? rawFallback
  const expandable = state !== 'preparing' && (sourceText !== null || outputText !== null)
  // "Fully expanded" opens the program's child rows, not the source block:
  // the source stays behind this row's own disclosure until the reader asks
  // for it. Outside that mode both states move together as before.
  const collapsible = expandable
  const sourceOpen = expandable && expanded
  const groupOpen = expandable && (programCallsOpen || expanded)
  const running = state === 'preparing' || state === 'running'

  const errorLine = state === 'error' && outputText !== null ? firstLine(outputText) : null
  const summaryText = errorLine ?? (description !== '' ? description : (block.callId ?? ''))
  const inlineImagesSupported = props.supportsInlineImages ?? supportsInlinePreviewImages()
  const previewImages = useMemo(
    () => (
      !groupOpen && state !== 'error' && state !== 'stopped' && inlineImagesSupported
        ? extractCodeRunPreviewImages(block)
        : []
    ),
    [block, groupOpen, inlineImagesSupported, state],
  )
  const effectiveLoadImage = props.loadImage ?? props.fallbackLoadImage
  const previewNode = previewImages.length > 0
    && typeof props.renderFactorySlot === 'function'
    && typeof effectiveLoadImage === 'function'
    ? props.renderFactorySlot('conversation.images.content', {
      images: previewImages,
      loadImage: effectiveLoadImage,
      align: 'start',
      inline: true,
    })
    : undefined

  const highlightedLines = useMemo(
    () => (sourceOpen && sourceText !== null ? tokenizeCodeLines(sourceText, language) : null),
    [sourceOpen, sourceText, language],
  )

  const onCopy = useCallback(() => {
    if (copied || sourceText === null) return
    const trimmed = sourceText.endsWith('\n') ? sourceText.slice(0, -1) : sourceText
    void copyTextToClipboard(trimmed).then((ok) => {
      if (!ok) return
      setCopied(true)
      setTimeout(() => { setCopied(false) }, 1000)
    })
  }, [copied, sourceText])

  const onRowKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (!collapsible || (event.key !== 'Enter' && event.key !== ' ')) return
    event.preventDefault()
    toggle()
  }, [collapsible, toggle])

  const a11yStatus = state === 'preparing'
    ? t('codeRunPreparing')
    : state === 'running'
      ? t('codeRunRunning')
      : state === 'error'
        ? t('codeRunFailed')
        : state === 'stopped'
          ? t('codeRunStopped')
          : null

  const wrapLabel = wrapped ? t('codeRunUnwrap') : t('codeRunWrap')
  const copyLabel = copied ? t('codeRunCopied') : t('codeRunCopy')

  return (
    <div
      className="dshc-code-root"
      data-variant="code"
      data-tool={props.toolName ?? 'code_run'}
      data-program-call={props.toolName ?? 'code_run'}
      data-collapsed={groupOpen ? 'false' : 'true'}
      data-state={state}
      data-activity={activityHeader.activity}
      data-subcall-count={activityHeader.count > 0 ? String(activityHeader.count) : undefined}
    >
      {a11yStatus !== null && <span className="dshc-code-visually-hidden">{a11yStatus}</span>}
      <div
        className="dshc-code-header"
        data-disclosure-header
        data-has-accessory={props.accessory != null ? '' : undefined}
        data-has-preview={previewNode != null ? '' : undefined}
      >
        <div
          className="dshc-code-row"
          data-disclosure-row
          data-expandable={collapsible ? 'true' : undefined}
          role={collapsible ? 'button' : undefined}
          tabIndex={collapsible ? 0 : undefined}
          aria-expanded={collapsible ? sourceOpen : undefined}
          onClick={collapsible ? toggle : undefined}
          onKeyDown={collapsible ? onRowKeyDown : undefined}
        >
          <span className="dshc-code-leading" aria-hidden="true">
            {sourceOpen ? (
              collapsible ? <ChevronUpIcon /> : activityIcon
            ) : (
              <>
                <span className="dshc-code-icon-idle">{activityIcon}</span>
                {collapsible && <span className="dshc-code-chevron-hover"><ChevronDownIcon /></span>}
              </>
            )}
          </span>
          <span className="dshc-code-text-flow" data-running={running ? 'true' : undefined}>
            <span className="dshc-code-title">{activityHeader.title}</span>
            {summaryText !== '' && (
              <>
                <span className="dshc-code-sep" aria-hidden="true" />
                <span
                  className="dshc-code-summary"
                  data-state={state === 'error' || state === 'stopped' ? state : undefined}
                >
                  {summaryText}
                </span>
              </>
            )}
          </span>
        </div>
        {props.accessory != null && <span className="dshc-code-accessory" data-disclosure-accessory="">{props.accessory}</span>}
        {previewNode != null && <span className="dshc-code-preview">{previewNode}</span>}
      </div>

      {sourceOpen && (
        <div className="dshc-code-body-wrap">
          {sourceText !== null && highlightedLines !== null && (
            <div className="dshc-code-body-scroll">
              <div
                className="dshc-code-card md-code-block"
                data-code-wrap={wrapped ? 'true' : 'false'}
              >
                <div className="dshc-code-toolbar" data-code-block-banner>
                  <span className="dshc-code-lang">{language}</span>
                  <div className="dshc-code-actions">
                    <button
                      type="button"
                      className="dshc-code-action"
                      title={wrapLabel}
                      aria-label={t('codeRunWrap')}
                      aria-pressed={wrapped}
                      onClick={() => { setWrapped((prev) => !prev) }}
                    >
                      {wrapped ? <NowrapIcon /> : <WrapIcon />}
                    </button>
                    <button
                      type="button"
                      className="dshc-code-action"
                      title={copyLabel}
                      aria-label={copyLabel}
                      onClick={onCopy}
                    >
                      {copied ? <CheckIcon /> : <CopyIcon />}
                    </button>
                  </div>
                </div>
                <pre className="shiki css-variables dshc-code-pre" tabIndex={0}>
                  <code>
                    {highlightedLines.map((line, lineIndex) => (
                      <Fragment key={lineIndex}>
                        {lineIndex > 0 && '\n'}
                        <span className="line">
                          {line.map((span, spanIndex) => {
                            const color = SHIKI_TOKEN_COLORS[span.kind]
                            return color === undefined
                              ? <Fragment key={spanIndex}>{span.text}</Fragment>
                              : <span key={spanIndex} style={{ color }}>{span.text}</span>
                          })}
                        </span>
                      </Fragment>
                    ))}
                  </code>
                </pre>
              </div>
            </div>
          )}

          {outputText !== null && (
            <div className="dshc-code-io-card">
              <div className="dshc-code-io-section">
                <span className="dshc-code-io-label">{t('codeRunOutput')}</span>
                <span
                  className="dshc-code-io-text"
                  data-error={state === 'error' ? 'true' : undefined}
                >
                  {outputText}
                </span>
              </div>
            </div>
          )}

          {inspect !== undefined && (
            <button
              type="button"
              className="dshc-code-inspect-btn"
              onClick={inspect}
            >
              <InspectIcon />
              {t('codeRunInspect')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function ProgramGlyphIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="8" cy="8" r="1.7" />
      <path d="M8 1.8v2.1M8 12.1v2.1M1.8 8h2.1M12.1 8h2.1" />
      <path d="M3.6 3.6l1.5 1.5M10.9 10.9l1.5 1.5M12.4 3.6l-1.5 1.5M5.1 10.9l-1.5 1.5" />
    </svg>
  )
}

/** Activity glyphs mirror the host program-call row's leading icon without importing host internals. */
function ActivityGlyph({ activity }: { readonly activity: CodeRunSubCallActivity }): React.JSX.Element {
  const paths: React.JSX.Element = activity === 'read' || activity === 'deliverables'
    ? <><path d="M4 1.8h5l3 3v9.4H4z" /><path d="M9 1.8v3h3" /><path d="M6 8h4M6 10.5h4" /></>
    : activity === 'search' || activity === 'discover'
      ? <><circle cx="6.8" cy="6.8" r="4" /><path d="M9.8 9.8l3.5 3.5" /></>
      : activity === 'edit'
        ? <><path d="M3 13l1-3 7.5-7.5 2 2L6 12z" /><path d="M9.8 4.2l2 2" /></>
        : activity === 'commands'
          ? <><rect x="2" y="3" width="12" height="10" rx="1.5" /><path d="M4.5 6l2 2-2 2M8 10h3.5" /></>
          : activity === 'web'
            ? <><circle cx="8" cy="8" r="6" /><path d="M2.5 8h11M8 2c1.7 1.8 2.4 3.8 2.4 6S9.7 12.2 8 14C6.3 12.2 5.6 10.2 5.6 8S6.3 3.8 8 2z" /></>
            : activity === 'agents'
              ? <><circle cx="5.5" cy="6" r="2.2" /><circle cx="11" cy="6" r="1.8" /><path d="M1.8 13c.3-2.4 1.6-3.6 3.7-3.6s3.4 1.2 3.7 3.6M8.8 9.8c.5-.5 1.2-.8 2.2-.8 2 0 3.1 1.1 3.4 3.2" /></>
              : activity === 'plan'
                ? <><rect x="3" y="2.2" width="10" height="11.6" rx="1.5" /><path d="M5.5 5.5h5M5.5 8h5M5.5 10.5h3" /><path d="M2.2 4h1.6M2.2 8h1.6M2.2 12h1.6" /></>
                : activity === 'questions'
                  ? <><circle cx="8" cy="8" r="6" /><path d="M6.2 6.1a1.9 1.9 0 1 1 3.3 1.4c-.7.6-1.5 1-1.5 2" /><path d="M8 12h.01" /></>
                  : activity === 'tasks'
                    ? <><circle cx="8" cy="8" r="6" /><path d="M8 4.2V8l2.7 1.7" /></>
                    : activity === 'media'
                      ? <><rect x="2" y="3" width="12" height="10" rx="1.5" /><circle cx="6" cy="6.5" r="1.2" /><path d="M2.5 11.5l3.2-3 2.4 2.2 2-1.8 3.2 3" /></>
                      : activity === 'skills'
                        ? <><path d="M8 1.8l1.3 3.9 3.9 1.3-3.9 1.3L8 12.2 6.7 8.3 2.8 7l3.9-1.3z" /><path d="M12.5 11.2l.5 1.4 1.4.5-1.4.5-.5 1.4-.5-1.4-1.4-.5 1.4-.5z" /></>
                        : activity === 'plugins'
                          ? <><path d="M3 3h4v2.2a1.4 1.4 0 1 0 2.8 0V3H13v4h-2.2a1.4 1.4 0 1 0 0 2.8H13V13H9.8v-2.2a1.4 1.4 0 1 0-2.8 0V13H3V9.8h2.2a1.4 1.4 0 1 0 0-2.8H3z" /></>
                          : activity === 'workflows'
                            ? <><circle cx="4" cy="3.5" r="1.5" /><circle cx="12" cy="3.5" r="1.5" /><circle cx="8" cy="12.5" r="1.5" /><path d="M4 5v1.5c0 2 4 1.5 4 4.5M12 5v1.5c0 2-4 1.5-4 4.5" /></>
                            : activity === 'messages'
                              ? <><path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z" /></>
                              : <><circle cx="8" cy="8" r="6" /><path d="M8 4.5v7M4.5 8h7" /></>
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      {paths}
    </svg>
  )
}

function ChevronDownIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 6l4 4 4-4" />
    </svg>
  )
}

function ChevronUpIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 10l4-4 4 4" />
    </svg>
  )
}

function CopyIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 5.5V3.8A1.3 1.3 0 0 0 9.2 2.5H3.8A1.3 1.3 0 0 0 2.5 3.8v5.4a1.3 1.3 0 0 0 1.3 1.3h1.7" />
    </svg>
  )
}

function CheckIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3.2 8.4l3.1 3.1 6.5-6.5" />
    </svg>
  )
}

function WrapIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.5 4h11" />
      <path d="M2.5 8h8.5a2.2 2.2 0 1 1 0 4.4H8.2" />
      <path d="M9.8 10.8L8 12.4l1.8 1.6" />
      <path d="M2.5 12.4h3" />
    </svg>
  )
}

function NowrapIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.5 4h11" />
      <path d="M2.5 8h11" />
      <path d="M11.5 6.2L13.5 8l-2 1.8" />
      <path d="M2.5 12h7" />
    </svg>
  )
}

function InspectIcon(): React.JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="7.2" cy="7.2" r="4.5" />
      <path d="M10.6 10.6L13.8 13.8" />
    </svg>
  )
}
