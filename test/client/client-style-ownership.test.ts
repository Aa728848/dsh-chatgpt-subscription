// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { PLUGIN_ID } from '../../src/client/common/plugin-style.ts'
import { installStyles } from '../../src/client/providers/codex-chatgpt/styles.ts'
import { installClaudeStyles } from '../../src/client/providers/claude/styles.ts'
import { installKimiCodeStyles } from '../../src/client/providers/kimi-code/styles.ts'
import { installMinimaxCodeStyles } from '../../src/client/providers/minimax-code/styles.ts'
import { installGlmCodingPlanStyles } from '../../src/client/providers/glm-coding-plan/styles.ts'
import { installPoolStyles } from '../../src/client/common/styles.ts'
import { installMermaidStyles } from '../../src/client/features/mermaid/styles.ts'
import { installStepCodeStyles } from '../../src/client/providers/step-code/styles.ts'
import { installProgressUpdatesStyles } from '../../src/client/features/progress-updates/styles.ts'
import { installWorkBuddyStyles } from '../../src/client/providers/workbuddy/styles.ts'
import { installSubagentStyles } from '../../src/client/features/subagent/styles.ts'

/** Every sheet this plugin injects, by its `data-plugin-css` sub-name. */
const SHEETS = [
  { name: 'main', install: installStyles },
  { name: 'claude', install: installClaudeStyles },
  { name: 'kimi-code', install: installKimiCodeStyles },
  { name: 'minimax-code', install: installMinimaxCodeStyles },
  { name: 'glm-coding-plan', install: installGlmCodingPlanStyles },
  { name: 'pool', install: installPoolStyles },
  { name: 'mermaid', install: installMermaidStyles },
  { name: 'step-code', install: installStepCodeStyles },
  { name: 'progress-updates', install: installProgressUpdatesStyles },
  { name: 'workbuddy', install: installWorkBuddyStyles },
  { name: 'subagent', install: installSubagentStyles },
] as const

const owned = (): HTMLStyleElement[] =>
  [...document.querySelectorAll<HTMLStyleElement>(`style[data-plugin="${PLUGIN_ID}"]`)]

const installAll = (): void => {
  for (const sheet of SHEETS) sheet.install()
}

afterEach(() => {
  for (const tag of owned()) tag.remove()
})

describe('plugin stylesheet ownership', () => {
  it('tags every injected sheet, leaving nothing for another package to claim', () => {
    installAll()
    // The client module system claims any untagged style element for the next package and later deletes it; every injected sheet must therefore be tagged.
    expect(document.querySelectorAll('style:not([data-plugin])')).toHaveLength(0)
    expect(owned()).toHaveLength(SHEETS.length)
    expect(owned().map((tag) => tag.getAttribute('data-plugin-css'))).toEqual(
      SHEETS.map((sheet) => `${PLUGIN_ID}/${sheet.name}`),
    )
  })

  it('keeps the shared provider design system reachable from the ChatGPT tab', () => {
    // The hub's ChatGPT tab uses the shared `.dsha-*` classes installed by sibling provider modules.
    installKimiCodeStyles()
    const base = owned().filter((tag) => (tag.textContent ?? '').includes('.dsha-page'))
    expect(base.length).toBeGreaterThan(0)
    for (const tag of base) expect(tag.getAttribute('data-plugin')).toBe(PLUGIN_ID)
  })

  it('restores every sheet after the module system drops the package styles', () => {
    installAll()
    // `removeOwnedStyles()` deletes tags by owner on reload, replacement or prune.
    for (const tag of owned()) tag.remove()
    expect(owned()).toHaveLength(0)
    installAll()
    expect(owned()).toHaveLength(SHEETS.length)
    expect(owned().every((tag) => (tag.textContent ?? '').length > 0)).toBe(true)
  })

  it('reclaims a legacy untagged sheet that another package had already claimed', () => {
    // A plain tag injected by an older bundle must be adopted and re-stamped, not left for the module system to delete.
    const legacy = document.createElement('style')
    legacy.id = 'dsh-kimi-code-settings-style'
    legacy.dataset.plugin = 'some-other-package'
    legacy.textContent = '.dsha-page{display:flex}'
    document.head.append(legacy)

installKimiCodeStyles()

    const adopted = [...document.querySelectorAll<HTMLStyleElement>('style')].filter(
      (tag) => tag.getAttribute('data-plugin-css') === `${PLUGIN_ID}/kimi-code`,
    )
    expect(adopted).toHaveLength(1)
    expect(adopted[0]).toBe(legacy)
    expect(legacy.dataset.plugin).toBe(PLUGIN_ID)
    expect(legacy.textContent).toContain('.dsha-account-card')
  })

  it('refreshes stale CSS from an older bundle instead of deduping to a no-op', () => {
    installKimiCodeStyles()
    const tag = owned()[0]!
    tag.textContent = '.stale-from-old-bundle{}'
    installKimiCodeStyles()
    expect(owned()).toHaveLength(1)
    expect(tag.textContent).toContain('.dsha-page')
    expect(tag.textContent).not.toContain('.stale-from-old-bundle')
  })
})
