// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { AccountProtocolSelect, LineProtocolSection } from '../../src/client/common/LineProtocolSection.tsx'

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

let container: HTMLDivElement
let root: Root
const options = [
  { value: 'chat-completions', label: 'Chat Completions' },
  { value: 'responses', label: 'Responses' },
  { value: 'messages', label: 'Anthropic Messages' },
]

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function change(select: HTMLSelectElement, value: string): void {
  act(() => {
    select.value = value
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

describe('shared API protocol controls', () => {
  it('renders a line default in the shared settings row and reports concrete changes', () => {
    const onChange = vi.fn()
    act(() => root.render(createElement(LineProtocolSection, {
      heading: 'API 协议', label: '线路默认协议', hint: '自动沿用现有路由；手动锁定不回退。', autoLabel: '自动（按模型）',
      value: 'auto', options, onChange,
    })))
    const section = container.querySelector('section.dsha-group')
    expect(section?.querySelector('.dsha-grouphead h3')?.textContent).toBe('API 协议')
    expect(section?.querySelector('.dsha-pref-row .dsha-muted')?.textContent).toContain('自动沿用')
    const select = section!.querySelector('select.dsha-select') as HTMLSelectElement
    expect(select.getAttribute('aria-label')).toBe('线路默认协议')
    expect([...select.options].map(option => option.value)).toEqual(['auto', 'chat-completions', 'responses', 'messages'])
    expect(select.value).toBe('auto')
    change(select, 'responses')
    expect(onChange).toHaveBeenCalledWith('responses')
  })

  it('renders the compact account override with inherit and explicit auto choices', () => {
    const onChange = vi.fn()
    act(() => root.render(createElement(AccountProtocolSelect, {
      lineLabel: 'API 协议', accountLabel: '工作账号', inheritLabel: '跟随线路默认', autoLabel: '自动（按模型）',
      value: 'inherit', options, onChange,
    })))
    const select = container.querySelector('label.dsha-account-protocol select.dsha-select') as HTMLSelectElement
    expect(select.getAttribute('aria-label')).toBe('API 协议 · 工作账号')
    expect([...select.options].map(option => option.value)).toEqual(['inherit', 'auto', 'chat-completions', 'responses', 'messages'])
    change(select, 'auto')
    expect(onChange).toHaveBeenCalledWith('auto')
  })

  it('keeps disabled controls inert so in-flight writes cannot overlap', () => {
    const onChange = vi.fn()
    act(() => root.render(createElement(LineProtocolSection, {
      heading: 'API 协议', label: '线路默认协议', hint: 'hint', autoLabel: 'auto', value: 'messages', options, disabled: true, onChange,
    })))
    const select = container.querySelector('select') as HTMLSelectElement
    expect(select.disabled).toBe(true)
    expect(select.value).toBe('messages')
  })
})
