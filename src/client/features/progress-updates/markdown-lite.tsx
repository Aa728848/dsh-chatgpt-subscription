import { createElement } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import katex from 'katex'

/** Inline markers: code spans, `$…$`, `\(…\)` and `**bold**`, mixable. The `$` lookarounds avoid swallowing prices, and code wins when both start at the same point. */
const INLINE = /(`[^`]+`)|(\$(?![\s$])[^$\n]*[^\s$\n]\$(?![\d$]))|(\\\([^\n]+?\\\))|(\*\*[^*]+\*\*)/g

/** System monospace stack only; no external font. */
const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace'

/** KaTeX emits hyphenated plain declarations only, so camel-casing is the whole mapping. */
function styleObject(css: string): CSSProperties {
  const style: Record<string, string> = {}
  for (const declaration of css.split(';')) {
    const colon = declaration.indexOf(':')
    if (colon === -1) continue
    const name = declaration.slice(0, colon).trim()
    const key = name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())
    style[key] = declaration.slice(colon + 1).trim()
  }
  return style
}

/** Numeric node kinds instead of `Node.*` globals keep this module loadable with a partial DOM. */
function domToReact(node: ChildNode, key: number): ReactNode {
  if (node.nodeType === 3) return node.textContent
  if (node.nodeType !== 1) return null
  const element = node as Element
  const props: Record<string, unknown> = { key }
  for (const attribute of element.attributes) {
    if (attribute.name === 'class') props['className'] = attribute.value
    else if (attribute.name === 'style') props['style'] = styleObject(attribute.value)
    else props[attribute.name] = attribute.value
  }
  const children = [...element.childNodes].map(domToReact)
  return children.length === 0
    ? createElement(element.localName, props)
    : createElement(element.localName, props, ...children)
}

/** Three-stage KaTeX fallback: strict, then ignore-errors, then an error span; a streaming unclosed formula must never throw. */
function renderTexToReact(tex: string, displayMode: boolean): ReactNode {
  let html: string
  try {
    html = katex.renderToString(tex, { displayMode, throwOnError: true })
  } catch (error) {
    try {
      html = katex.renderToString(tex, { displayMode, strict: 'ignore', throwOnError: false })
    } catch {
      return (
        <span className="katex-error" data-dsh-part="md-math-error" style={{ color: '#cc0000' }} title={String(error)}>
          {tex}
        </span>
      )
    }
  }
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  return [...parsed.body.childNodes].map(domToReact)
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = []
  let last = 0
  let index = 0
  for (const match of text.matchAll(INLINE)) {
    const at = match.index ?? 0
    if (at > last) nodes.push(text.slice(last, at))
    const whole = match[0]
    const key = keyPrefix + '-' + String(index)
    if (match[1] !== undefined) {
      nodes.push(<code key={key} data-dsh-part="md-code">{whole.slice(1, -1)}</code>)
    } else if (match[2] !== undefined) {
      nodes.push(<span key={key} data-dsh-part="md-math">{renderTexToReact(whole.slice(1, -1), false)}</span>)
    } else if (match[3] !== undefined) {
      nodes.push(<span key={key} data-dsh-part="md-math">{renderTexToReact(whole.slice(2, -2), false)}</span>)
    } else {
      nodes.push(<strong key={key} data-dsh-part="md-strong">{whole.slice(2, -2)}</strong>)
    }
    last = at + whole.length
    index += 1
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}

export type ColumnAlign = 'left' | 'center' | 'right'

type Block =
  | { kind: 'p', lines: string[] }
  | { kind: 'ul', items: string[] }
  | { kind: 'ol', items: string[] }
  | { kind: 'h', level: number, text: string }
  | { kind: 'table', header: string[], aligns: ColumnAlign[], rows: string[][] }
  | { kind: 'code', lang: string, code: string }
  | { kind: 'math', tex: string }

const FENCE_OPEN = /^(`{3,}|~{3,})\s*(.*)$/

const MATH_OPEN = /^(\$\$|\\\[)([\s\S]*)$/

const TABLE_SEPARATOR = /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/

/** Split on unescaped pipes, then drop the empty edge cells; `\|` is a literal pipe, swapped for a placeholder around the split. */
export function splitRow(line: string): string[] {
  const PH = '\u0000'
  const cells = line.replaceAll('\\|', PH).split('|').map((cell) => cell.replaceAll(PH, '|').trim())
  if (cells.length > 0 && cells[0] === '') cells.shift()
  if (cells.length > 0 && cells[cells.length - 1] === '') cells.pop()
  return cells
}

export function alignmentsOf(line: string): ColumnAlign[] {
  return splitRow(line).map((cell) => {
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    if (left && right) return 'center'
    if (right) return 'right'
    return 'left'
  })
}

function isSeparator(line: string): boolean {
  return line.includes('-') && TABLE_SEPARATOR.test(line)
}

/** CommonMark closing fence: same character, at least as long, nothing else on the line. Otherwise an inner fence or a language-tagged opener would end the block. */
function isFenceClose(line: string, char: string, minLength: number): boolean {
  if (line.length < minLength) return false
  for (const each of line) if (each !== char) return false
  return true
}

export function parseBlocks(source: string): Block[] {
  const blocks: Block[] = []
  let paragraph: string[] = []
  const flushParagraph = (): void => {
    if (paragraph.length > 0) {
      blocks.push({ kind: 'p', lines: paragraph })
      paragraph = []
    }
  }
  const lastBlock = (): Block | undefined => blocks[blocks.length - 1]
  const rows = source.replaceAll('\r\n', '\n').split('\n')

  for (let index = 0; index < rows.length; index += 1) {
    const line = rows[index].trimEnd()
    const trimmed = line.trim()

    if (trimmed === '') {
      flushParagraph()
      continue
    }

    /** Fences are recognised before paragraphs; an unclosed opener from a stream swallows the rest rather than exposing the fence text. */
    const fence = FENCE_OPEN.exec(trimmed)
    if (fence !== null) {
      flushParagraph()
      const marker = fence[1]
      const fenceChar = marker.slice(0, 1)
      const info = fence[2].trim()
      // Only the first word of the info string is the language label.
      const lang = info === '' ? '' : info.split(/\s+/)[0]
      const body: string[] = []
      index += 1
      while (index < rows.length && !isFenceClose(rows[index].trim(), fenceChar, marker.length)) {
        // Preserve code-body whitespace verbatim; consistency inside code matters more than tidy output.
        body.push(rows[index])
        index += 1
      }
      blocks.push({ kind: 'code', lang, code: body.join('\n') })
      continue
    }

    /** Block math (`$$`, `\[`) in one-line, standalone-opener and body-on-opener forms, including the unclosed streaming state. */
    const math = MATH_OPEN.exec(trimmed)
    if (math !== null) {
      flushParagraph()
      const closer = math[1] === '$$' ? '$$' : '\\]'
      const rest = math[2]
      const inlineClose = rest.indexOf(closer)
      if (inlineClose !== -1) {
        blocks.push({ kind: 'math', tex: rest.slice(0, inlineClose).trim() })
        continue
      }
      const body: string[] = []
      if (rest.trim() !== '') body.push(rest)
      index += 1
      while (index < rows.length) {
        const closeAt = rows[index].indexOf(closer)
        if (closeAt !== -1) {
          body.push(rows[index].slice(0, closeAt))
          break
        }
        body.push(rows[index])
        index += 1
      }
      blocks.push({ kind: 'math', tex: body.join('\n').trim() })
      continue
    }

    /** A table needs the current row plus a matching separator row two rows ahead; a lone pipe in prose must not start one. */
    const next = index + 1 < rows.length ? rows[index + 1].trim() : ''
    if (trimmed.includes('|') && isSeparator(next)) {
      const header = splitRow(trimmed)
      const aligns = alignmentsOf(next)
      if (header.length > 0) {
        flushParagraph()
        const body: string[][] = []
        index += 2
        while (index < rows.length) {
          const rowLine = rows[index].trim()
          if (rowLine === '' || !rowLine.includes('|')) break
          body.push(splitRow(rowLine))
          index += 1
        }
        index -= 1
        blocks.push({ kind: 'table', header, aligns, rows: body })
        continue
      }
    }

    const heading = /^(#{1,3})\s+(.*)$/.exec(trimmed)
    if (heading !== null) {
      flushParagraph()
      blocks.push({ kind: 'h', level: heading[1].length, text: heading[2] })
      continue
    }

    const ordered = /^\d+[.)]\s+(.*)$/.exec(trimmed)
    if (ordered !== null) {
      flushParagraph()
      const previous = lastBlock()
      if (previous?.kind === 'ol') previous.items.push(ordered[1])
      else blocks.push({ kind: 'ol', items: [ordered[1]] })
      continue
    }

    const unordered = /^[-*\u2022]\s+(.*)$/.exec(trimmed)
    if (unordered !== null) {
      flushParagraph()
      const previous = lastBlock()
      if (previous?.kind === 'ul') previous.items.push(unordered[1])
      else blocks.push({ kind: 'ul', items: [unordered[1]] })
      continue
    }

    paragraph.push(line)
  }
  flushParagraph()
  return blocks
}

export function MarkdownLite({ text }: { text: string }): ReactNode {
  const blocks = parseBlocks(text)
  return (
    <>
      {blocks.map((block, blockIndex) => {
        const key = 'b' + String(blockIndex)
        if (block.kind === 'h') {
          const size = block.level === 1 ? '15px' : block.level === 2 ? '14px' : '13px'
          return <p key={key} data-dsh-part="md-h" style={{ margin: '8px 0 3px', fontSize: size, fontWeight: 600 }}>{renderInline(block.text, key)}</p>
        }
        if (block.kind === 'code') {
          return (
            /* Horizontal scrolling lives on the outer container: flex/grid items have content-based min width, and both body containers wrap long code otherwise. */
            <div key={key} data-dsh-part="md-code-block" style={{ margin: '6px 0', maxWidth: '100%', minWidth: 0, overflowX: 'auto' }}>
              {/* The language label is a heading only; no shiki, by explicit user request. */}
              {block.lang !== '' && (
                <div
                  data-dsh-part="md-code-lang"
                  style={{ color: 'var(--dsw-alias-label-tertiary, #8f8d84)', fontFamily: MONO, fontSize: '11px', lineHeight: '1.4', margin: '0 0 2px 2px' }}
                >
                  {block.lang}
                </div>
              )}
              <pre
                data-dsh-part="md-pre"
                style={{
                  background: 'var(--dsw-alias-bg-layer-2, #f2f1ea)',
                  border: '0.5px solid var(--dsw-alias-border-l2, #e3e1d5)',
                  borderRadius: '8px',
                  boxSizing: 'border-box',
                  fontSize: '12px',
                  lineHeight: '1.5',
                  margin: 0,
                  overflowX: 'auto',
                  padding: '8px 10px',
                }}
              >
                {/* Code bodies render verbatim: no inline markers or formulas. */}
                <code data-dsh-part="md-code-fence" style={{ fontFamily: MONO, whiteSpace: 'pre' }}>{block.code}</code>
              </pre>
            </div>
          )
        }
        if (block.kind === 'math') {
          return (
            <div key={key} data-dsh-part="md-math-block" style={{ margin: '8px 0', overflowX: 'auto', overflowY: 'hidden' }}>
              {renderTexToReact(block.tex, true)}
            </div>
          )
        }
        if (block.kind === 'table') {
          /** Cells parse inline markers; alignment goes on `style` because tables have no class. */
          const cellStyle = (column: number): { textAlign: ColumnAlign, padding: string, verticalAlign: 'top' } => ({
            textAlign: block.aligns[column] ?? 'left',
            padding: '3px 8px',
            verticalAlign: 'top',
          })
          return (
            <div key={key} data-dsh-part="md-table-wrap" style={{ overflowX: 'auto', margin: '6px 0' }}>
              <table data-dsh-part="md-table" style={{ borderCollapse: 'collapse', fontSize: '12px', lineHeight: '1.5' }}>
                <thead>
                  <tr>
                    {block.header.map((cell, column) => (
                      <th
                        key={key + '-h' + String(column)}
                        data-dsh-part="md-th"
                        style={{ ...cellStyle(column), borderBottom: '1px solid var(--dsw-alias-border-l2, rgb(0 0 0 / 15%))', fontWeight: 600 }}
                      >
                        {renderInline(cell, key + '-h' + String(column))}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, rowIndex) => (
                    <tr key={key + '-r' + String(rowIndex)}>
                      {/* A short data row is padded with empty cells so columns line up. */}
                      {block.header.map((_, column) => (
                        <td
                          key={key + '-r' + String(rowIndex) + '-' + String(column)}
                          data-dsh-part="md-td"
                          style={{ ...cellStyle(column), borderBottom: '1px solid var(--dsw-alias-border-l3, rgb(0 0 0 / 7%))' }}
                        >
                          {renderInline(row[column] ?? '', key + '-r' + String(rowIndex) + '-' + String(column))}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
        if (block.kind === 'ul' || block.kind === 'ol') {
          const items = block.items.map((item, itemIndex) => {
            const itemKey = key + '-' + String(itemIndex)
            return <li key={itemKey} style={{ margin: '2px 0' }}>{renderInline(item, itemKey)}</li>
          })
          return block.kind === 'ul'
            ? <ul key={key} data-dsh-part="md-ul" style={{ margin: '5px 0', paddingLeft: '18px' }}>{items}</ul>
            : <ol key={key} data-dsh-part="md-ol" style={{ margin: '5px 0', paddingLeft: '18px' }}>{items}</ol>
        }
        return (
          <p key={key} data-dsh-part="md-p" style={{ margin: '0 0 7px', whiteSpace: 'pre-wrap' }}>
            {renderInline(block.lines.join('\n'), key)}
          </p>
        )
      })}
    </>
  )
}
