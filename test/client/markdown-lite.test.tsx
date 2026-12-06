// @vitest-environment jsdom
/** Progress-body renderer: fenced code and block math become elements, unclosed fences swallow the rest (streaming), and prices like "$5 to $10" stay text. jsdom is required because KaTeX emits HTML parsed by DOMParser. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { MarkdownLite, parseBlocks } from '../../src/client/features/progress-updates/markdown-lite.tsx'

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  globalThis.IS_REACT_ACT_ENVIRONMENT = undefined
})

async function renderMarkdown(text: string): Promise<HTMLDivElement> {
  await act(async () => {
    root.render(createElement(MarkdownLite as never, { text }))
  })
  return container
}

function part(host: HTMLElement, name: string): Element | null {
  return host.querySelector('[data-dsh-part="' + name + '"]')
}

describe('围栏代码块', () => {
  it('带语言标签的围栏：渲染 pre+code，语言标签显示在顶上', async () => {
    const source = ['先看这段：', '', '```ts', 'const a: number = 1', 'console.log(a)', '```'].join('\n')
    const host = await renderMarkdown(source)
    expect(part(host, 'md-code-lang')?.textContent).toBe('ts')
    const code = part(host, 'md-code-fence')!
    expect(code.tagName).toBe('CODE')
    expect(code.textContent).toBe('const a: number = 1\nconsole.log(a)')
    expect(code.parentElement?.tagName).toBe('PRE')
    expect(host.textContent).not.toContain('```')
  })

  it('无语言标签的围栏：不渲染语言标签那一行', async () => {
    const source = ['```', 'plain text', '```'].join('\n')
    const host = await renderMarkdown(source)
    expect(part(host, 'md-code-lang')).toBeNull()
    expect(part(host, 'md-code-fence')?.textContent).toBe('plain text')
  })

  it('波浪号围栏与四反引号围栏都认，四反引号块里可以放三反引号', async () => {
    const source = ['~~~sh', 'npm test', '~~~', '', '````md', '```js', '```', '````'].join('\n')
    const host = await renderMarkdown(source)
    const blocks = host.querySelectorAll('[data-dsh-part="md-code-block"]')
    expect(blocks.length).toBe(2)
    expect(blocks[0].querySelector('[data-dsh-part="md-code-lang"]')?.textContent).toBe('sh')
    expect(blocks[0].querySelector('[data-dsh-part="md-code-fence"]')?.textContent).toBe('npm test')
    expect(blocks[1].querySelector('[data-dsh-part="md-code-fence"]')?.textContent).toBe('```js\n```')
  })

  it('未闭合的围栏（流式输出中途态）把剩余内容整段吞进代码块', async () => {
    const source = ['跑完了：', '```ts', 'const a = 1', 'console.log(a)'].join('\n')
    const blocks = parseBlocks(source)
    expect(blocks).toEqual([
      { kind: 'p', lines: ['跑完了：'] },
      { kind: 'code', lang: 'ts', code: 'const a = 1\nconsole.log(a)' },
    ])
  })

  it('代码块里的粗体、行内 code 与公式都原样保留，不当标记解析', async () => {
    const source = ['```md', '**不是粗体**', '`inner`', '$x^2$', '```'].join('\n')
    const host = await renderMarkdown(source)
    const code = part(host, 'md-code-fence')!
    expect(code.textContent).toBe('**不是粗体**\n`inner`\n$x^2$')
    expect(code.querySelector('strong')).toBeNull()
    expect(code.querySelector('span[data-dsh-part="md-math"]')).toBeNull()
    expect(host.querySelector('.katex')).toBeNull()
  })

  it('围栏代码块会打断段落，闭合之后的行重新成段', () => {
    const source = ['前文', '```', 'code', '```', '后文'].join('\n')
    const blocks = parseBlocks(source)
    expect(blocks.map((block) => block.kind)).toEqual(['p', 'code', 'p'])
  })
})

describe('数学公式', () => {
  it('行内 $…$ 用 KaTeX 渲染成元素树', async () => {
    const host = await renderMarkdown('质量与能量满足 $E=mc^2$ 的关系。')
    const math = part(host, 'md-math')!
    expect(math.querySelector('.katex')).not.toBeNull()
    expect(host.textContent).toContain('质量与能量满足')
    expect(host.textContent).toContain('的关系。')
    expect(host.textContent).not.toContain('$')
  })

  it('行内反斜杠括号写法同样按公式渲染', async () => {
    const host = await renderMarkdown('令 \\(\\alpha + \\beta\\) 为常数。')
    expect(part(host, 'md-math')?.querySelector('.katex')).not.toBeNull()
    expect(host.textContent).not.toContain('\\(')
  })

  it('块级 $$…$$ 独占一块并带上 katex-display', async () => {
    const source = ['$$', 'a^2 + b^2 = c^2', '$$'].join('\n')
    const host = await renderMarkdown(source)
    const block = part(host, 'md-math-block')!
    expect(block.querySelector('.katex-display')).not.toBeNull()
    expect(block.querySelector('.katex')).not.toBeNull()
    expect(host.querySelector('[data-dsh-part="md-p"]')).toBeNull()
  })

  it('单行 $$…$$ 与方括号写法都认', async () => {
    const host = await renderMarkdown(['$$x=1$$', '', '\\[y=2\\]'].join('\n'))
    expect(host.querySelectorAll('[data-dsh-part="md-math-block"]').length).toBe(2)
    expect(host.querySelectorAll('.katex-display').length).toBe(2)
  })

  it('价格 $5 到 $10 不会被误判成公式', async () => {
    const host = await renderMarkdown('价格 $5 到 $10')
    expect(host.querySelector('.katex')).toBeNull()
    expect(part(host, 'md-math')).toBeNull()
    expect(part(host, 'md-p')?.textContent).toBe('价格 $5 到 $10')
  })

  it('一边的 $ 找不到合格闭合时整行保持纯文本', async () => {
    const host = await renderMarkdown('预算 $ 12 元')
    expect(host.querySelector('.katex')).toBeNull()
    expect(part(host, 'md-p')?.textContent).toBe('预算 $ 12 元')
  })

  it('写坏的 TeX 不抛异常，降级成 katex-error', async () => {
    const host = await renderMarkdown('这里 $x^{$ 会失败')
    const error = host.querySelector('.katex-error')
    expect(error).not.toBeNull()
    // KaTeX's own fallback shape: `katex-error` text is the source that failed to parse.
    expect(error?.textContent).toBe('x^{')
    expect(host.textContent).toContain('这里')
  })

  it('解析器把块级公式切成独立的 math 块', () => {
    const source = ['前文', '$$', 'x^2', '$$', '后文'].join('\n')
    const blocks = parseBlocks(source)
    expect(blocks).toEqual([
      { kind: 'p', lines: ['前文'] },
      { kind: 'math', tex: 'x^2' },
      { kind: 'p', lines: ['后文'] },
    ])
  })
})

describe('既有行为不回归', () => {
  it('GFM 表格仍然渲染成 table，对齐与单元格照旧', async () => {
    const source = ['| 项 | 值 |', '| --- | ---: |', '| a | 1 |', '| b | 2 |'].join('\n')
    const host = await renderMarkdown(source)
    expect(host.querySelectorAll('[data-dsh-part="md-th"]').length).toBe(2)
    expect(host.querySelectorAll('[data-dsh-part="md-td"]').length).toBe(4)
    const firstCell = host.querySelectorAll('[data-dsh-part="md-td"]')[1] as HTMLElement
    expect(firstCell.style.textAlign).toBe('right')
    expect(firstCell.textContent).toBe('1')
  })

  it('无序列表与有序列表仍然渲染成 ul / ol', async () => {
    const source = ['- 甲', '- 乙', '', '1. 一', '2. 二'].join('\n')
    const host = await renderMarkdown(source)
    expect(host.querySelectorAll('[data-dsh-part="md-ul"] > li').length).toBe(2)
    expect(host.querySelectorAll('[data-dsh-part="md-ol"] > li').length).toBe(2)
  })

  it('标题仍然渲染成 md-h，行内 code 与粗体仍然生效', async () => {
    const host = await renderMarkdown(['### 结论', '', '用 `npm run typecheck` 确认 **通过**'].join('\n'))
    const heading = part(host, 'md-h')!
    expect(heading.textContent).toBe('结论')
    expect((heading as HTMLElement).style.fontSize).toBe('13px')
    expect(part(host, 'md-code')?.textContent).toBe('npm run typecheck')
    expect(part(host, 'md-strong')?.textContent).toBe('通过')
  })

  it('段落保留换行（whiteSpace 是 pre-wrap）', async () => {
    const host = await renderMarkdown(['第一行', '第二行'].join('\n'))
    const paragraph = part(host, 'md-p') as HTMLElement
    expect(host.querySelectorAll('[data-dsh-part="md-p"]').length).toBe(1)
    expect(paragraph.textContent).toBe('第一行\n第二行')
    expect(paragraph.style.whiteSpace).toBe('pre-wrap')
  })

  it('空正文渲染空片段，不炸', async () => {
    const host = await renderMarkdown('')
    expect(host.textContent).toBe('')
  })
})
