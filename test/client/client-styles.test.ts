// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { installStyles } from '../../src/client/providers/codex-chatgpt/styles.ts'
import { installGlmCodingPlanStyles } from '../../src/client/providers/glm-coding-plan/styles.ts'
import { installHubStyles } from '../../src/client/hub/hub-styles.ts'
import { installKimiCodeStyles } from '../../src/client/providers/kimi-code/styles.ts'
import { installModelChecklistStyles } from '../../src/client/common/model-checklist-styles.ts'
import { installPoolStyles } from '../../src/client/common/styles.ts'
import { installWorkBuddyStyles } from '../../src/client/providers/workbuddy/styles.ts'

const SELECTOR = 'style[data-plugin-css="@eddyskywalker/dsh-chatgpt-subscription/main"]'
const HUB_SELECTOR = 'style[data-plugin-css="@eddyskywalker/dsh-chatgpt-subscription/hub"]'
const CHECKLIST_SELECTOR = 'style[data-plugin-css="@eddyskywalker/dsh-chatgpt-subscription/model-checklist"]'
const POOL_SELECTOR = 'style[data-plugin-css="@eddyskywalker/dsh-chatgpt-subscription/pool"]'
const KIMI_SELECTOR = 'style[data-plugin-css="@eddyskywalker/dsh-chatgpt-subscription/kimi-code"]'
const GLM_SELECTOR = 'style[data-plugin-css="@eddyskywalker/dsh-chatgpt-subscription/glm-coding-plan"]'
const WORKBUDDY_SELECTOR = 'style[data-plugin-css="@eddyskywalker/dsh-chatgpt-subscription/workbuddy"]'
const tags = () => document.querySelectorAll<HTMLStyleElement>(SELECTOR)

function sheetText(selector: string): string {
  const css = document.querySelector<HTMLStyleElement>(selector)?.textContent ?? ''
  return css.replace(/\/\*[\s\S]*?\*\//g, '')
}

/** Look up a rule by its exact selector: a cascade assertion is about the rule, not declaration order. */
function ruleBody(css: string, selector: string): string | undefined {
  for (const chunk of css.split('}')) {
    const [rawSelector, body] = chunk.split('{')
    if (rawSelector?.trim() === selector) return body
  }
  return undefined
}

afterEach(() => {
  for (const selector of [
    SELECTOR,
    HUB_SELECTOR,
    CHECKLIST_SELECTOR,
    POOL_SELECTOR,
    KIMI_SELECTOR,
    GLM_SELECTOR,
    WORKBUDDY_SELECTOR,
  ]) {
    for (const tag of [...document.querySelectorAll<HTMLStyleElement>(selector)]) tag.remove()
  }
})

describe('provider hub overview styles', () => {
  it('ships the overview card, the switch and the back bar as one tagged sheet', () => {
    installHubStyles()
    const css = document.querySelector<HTMLStyleElement>(HUB_SELECTOR)?.textContent ?? ''
    expect(css).toContain('.dsh-hub-list{')
    expect(css).toContain('.dsh-hub-row{')
    expect(css).toContain('.dsh-hub-brand-tile{')
    expect(css).toContain('.dsh-hub-switch[aria-checked=true]')
    expect(css).toContain('.dsh-hub-switch::after')
    expect(css).toContain('.dsh-hub-logo-handle{')
    expect(css).toContain('.dsh-hub-sheet{')
    expect(css).toContain('[data-drop-target=true]')
    expect(css).toContain('.dsh-hub-backbar{')
    expect(css).toContain('.dsh-hub-back{')
    expect(css).toContain('[data-enabled=false]')
  })

  it('no longer carries the removed tab strip in the main sheet', () => {
    installStyles()
    const css = tags()[0]!.textContent ?? ''
    expect(css).not.toContain('.dsh-hub-tabs')
    expect(css).not.toContain('.dsh-hub-card')
  })

  it('ships the in-row account quota block in the pool sheet', () => {
    installPoolStyles()
    const css = document.querySelector<HTMLStyleElement>(POOL_SELECTOR)?.textContent ?? ''
    // Quota follows the account, so its bar lives inside the account row.
    expect(css).toContain('.dsha-account-quota-row{')
    expect(css).toContain('.dsha-account-quota-fill{')
    expect(css).toContain('.dsha-account-quota-track{')
    // Warning and danger levels match the page-level bars.
    expect(css).toContain('[data-level=warning]')
    expect(css).toContain('[data-level=danger]')
  })

  it('dresses the shared quota block and account shell in the Kimi card language', () => {
    installPoolStyles()
    const css = sheetText(POOL_SELECTOR)
    // Every non-Kimi line renders this shared block, so its head, meter and reset note live here, not only in the Kimi sheet.
    expect(css).toContain('.dsha-account-quota-head::after{')
    expect(ruleBody(css, '.dsha-account-quota-track')).toContain('height:12px')
    expect(ruleBody(css, '.dsha-account-quota-meta')).toContain('grid-row:3')
    expect(ruleBody(css, '.dsha-account-card')).toContain('border-radius:14px')
    expect(css).toContain('.dsha-account-card:hover{')
  })

  it('ships the shared account-pool card skeleton every line depends on', () => {
    // The shared account-card skeleton must live in this sheet; a compound modifier rule must not be mistaken for the bare skeleton.
    installPoolStyles()
    const css = sheetText(POOL_SELECTOR)
    for (const selector of [
      '.dsha-accounts-list',
      '.dsha-account-card',
      '.dsha-account-card.active',
      '.dsha-account-header',
      '.dsha-account-identity',
      '.dsha-account-title',
      '.dsha-badges',
      '.dsha-badge.primary',
      '.dsha-badge.active',
      '.dsha-badge.cooldown',
      '.dsha-account-details',
      '.dsha-account-actions',
    ]) {
      expect(ruleBody(css, selector), selector).toBeDefined()
    }
  })

  it('ships the shared model checklist rows in their own sheet', () => {
    installModelChecklistStyles()
    const css = document.querySelector<HTMLStyleElement>(CHECKLIST_SELECTOR)?.textContent ?? ''
    expect(css).toContain('.dsh-mcl-option{')
    expect(css).toContain('.dsh-mcl-check{')
    expect(css).toContain('.dsh-mcl-option[aria-checked=true] .dsh-mcl-check')
    expect(css).toContain('.dsh-mcl-head{')
  })

  it('drops the replaced chip rules from the line sheets that still carried them', () => {
    // The shared checklist owns model rows; line sheets must not keep an unmatchable chip-list rule.
    installKimiCodeStyles()
    for (const selector of [KIMI_SELECTOR]) {
      const css = document.querySelector<HTMLStyleElement>(selector)?.textContent ?? ''
      expect(css).not.toContain('.dsha-models{')
      expect(css).toContain('.dsha-models-hint{')
    }
  })

  it('keeps the filled primary button painted while the pointer is on it', () => {
    // The shared hover tint must exclude the filled primary button, or a hovered "保存设置" becomes an empty pill.
    installKimiCodeStyles()
    for (const selector of [KIMI_SELECTOR]) {
      const css = sheetText(selector)
      // The unguarded rule that erased the fill must stay gone.
      expect(ruleBody(css, '.dsha-btn:hover:not(:disabled)')).toBeUndefined()
      const hover = ruleBody(css, '.dsha-btn:hover:not(:disabled):not(.dsha-btn-primary)')
      expect(hover).toBeDefined()
      // The fill the hover must not overwrite is still the info colour.
      expect(ruleBody(css, '.dsha-btn-primary')).toContain('var(--dsw-alias-button-info-fill')
    }
  })

  it('leaves the login row its own hierarchy instead of repainting every button', () => {
    // The login row must not paint all three entries: one primary plus two secondary alternatives must read as such.
    installGlmCodingPlanStyles()
    installWorkBuddyStyles()
    for (const selector of [GLM_SELECTOR, WORKBUDDY_SELECTOR]) {
      const css = sheetText(selector)
      expect(ruleBody(css, '.dsha-account-add-actions .dsha-btn')).toBeUndefined()
      // The row stays: it is the flex line every provider's login entries use.
      expect(ruleBody(css, '.dsha-account-add-actions')).toBeDefined()
    }
  })
})

describe('client stylesheet installation', () => {
  it('creates exactly one marked stylesheet element', () => {
    expect(installStyles()).toBeTypeOf('function')
    expect(tags()).toHaveLength(1)
    expect(tags()[0].dataset.plugin).toBe('@eddyskywalker/dsh-chatgpt-subscription')
    expect(tags()[0].textContent).toContain('.dsh-codex-page')
  })

  it('is idempotent: a second install never duplicates the tag', () => {
    installStyles()
    installStyles()
    expect(tags()).toHaveLength(1)
  })

  it('never removes the stylesheet on dispose — the document owns the tag', () => {
    const dispose = installStyles()
    dispose()
    expect(tags()).toHaveLength(1)
  })

  it('restores the stylesheet after something else removed it', () => {
    installStyles()
    tags()[0]!.remove()
    expect(tags()).toHaveLength(0)
    // Any later install (restart or remounted settings page) brings the sheet back.
    installStyles()
    expect(tags()).toHaveLength(1)
    expect(tags()[0]!.textContent).toContain('.dsh-codex-page')
  })

  it('refreshes stale content left by an older bundle', () => {
    installStyles()
    tags()[0]!.textContent = '.stale-from-old-bundle{}'
    installStyles()
    expect(tags()).toHaveLength(1)
    expect(tags()[0]!.textContent).toContain('.dsh-codex-page')
    expect(tags()[0]!.textContent).not.toContain('.stale-from-old-bundle')
  })

  it('keeps the stylesheet alive across a real Cordis restart and a stale-fiber teardown', async () => {
    const { Context } = await import('@deepseek-ai/cordis')
    const root = new Context()
    const plugin = { apply: () => installStyles() }
    await root.plugin(plugin)
    expect(tags()).toHaveLength(1)

    // A plugin fiber restart mounts a new fiber while the old one is still tearing down.
    const fiber = await root.plugin(plugin)
    await Promise.resolve()
    expect(tags()).toHaveLength(1)

    // The old fiber disposes after the new apply, the window where the previous disposer removed the only element and later installs deduped to a no-op.
    fiber.dispose()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(tags()).toHaveLength(1)
    expect(tags()[0]!.textContent).toContain('.dsh-codex-page')
  })

  it('recovers from the historical fiber-owned removal shape', async () => {
    const { Context } = await import('@deepseek-ai/cordis')
    const root = new Context()
    const owning = await root.plugin({
      apply: () => {
        installStyles()
        return () => document.querySelector(SELECTOR)?.remove()
      },
    })
    expect(tags()).toHaveLength(1)
    await root.plugin({ apply: () => installStyles() })
    expect(tags()).toHaveLength(1)

    owning.dispose()
    await new Promise((resolve) => setTimeout(resolve, 0))
    // The stale owner may still take the tag, but the next install must rebuild the sheet instead of deduping forever.
    expect(tags()).toHaveLength(0)
    installStyles()
    expect(tags()).toHaveLength(1)
  })
})
