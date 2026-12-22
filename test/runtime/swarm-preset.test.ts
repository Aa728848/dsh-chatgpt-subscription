import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { describe, expect, it } from 'vitest'
import { SWARM_PERSONA } from '../../src/host/runtime/presets/swarm-persona.ts'
import { SWARM_PRESET, SWARM_PRESET_ID, resolveSwarmPreset } from '../../src/host/runtime/presets/agent-preset.ts'
import { bundledPresetsRoot, BUNDLED_PRESET_IDS } from '../../src/host/runtime/presets/preset-sync.ts'

function personaBlockOf(yml: string): string {
  const lines = yml.split('\n')
  const start = lines.findIndex(line => line.trim() === 'prefix: |')
  if (start < 0) throw new Error('agent.cordis.yml carries no persona block')
  const block: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '') { block.push(''); continue }
    if (!line.startsWith('      ')) break
    block.push(line.slice(6))
  }
  return block.join('\n').replace(/\n+$/, '')
}

describe('bundled swarm preset', () => {
  const yml = readFileSync(join(bundledPresetsRoot(), SWARM_PRESET_ID, 'agent.cordis.yml'), 'utf8')
  it('ships a separate swarm preset with the swarm_board tool and no reverse-board', () => {
    expect(BUNDLED_PRESET_IDS).toContain(SWARM_PRESET_ID)
    expect(SWARM_PRESET.id).toBeDefined()
    expect(resolveSwarmPreset(() => true).id).toBeDefined()
    expect(yml).toContain('@eddyskywalker/dsh-chatgpt-subscription/swarm-board')
    expect(yml).toContain('      - swarm_board')
    expect(yml).not.toContain('reverse-board')
    expect(() => parseYaml(yml.replace(/!!js\s+/g, ''))).not.toThrow()
  })
  it('keeps YAML and runtime persona byte-identical and bounded', () => {
    expect(personaBlockOf(yml)).toBe(SWARM_PERSONA.replace(/\n+$/, ''))
    expect(SWARM_PERSONA.length).toBeLessThan(5500)
    expect(SWARM_PERSONA).toContain('remaining configured nesting depth')
    expect(SWARM_PERSONA).toContain('Never mutate or accept an ancestor board')
  })
})
