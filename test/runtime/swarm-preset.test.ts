import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DISPATCH_PRESET, DIRECT_PRESET, REVERSE_PRESET, resolveDispatchPreset } from '../../src/host/runtime/presets/agent-preset.ts'
import { bundledPresetsRoot, BUNDLED_PRESET_IDS, RETIRED_PRESET_IDS } from '../../src/host/runtime/presets/preset-sync.ts'
import { workerPreset } from '../../src/host/runtime/swarm/runner.ts'
import { openSwarm } from '../../src/host/runtime/swarm/model.ts'

describe('swarm execution inside Dispatch', () => {
  it('offers three presets and exposes the board only inside Dispatch Code Mode', () => {
    expect([...BUNDLED_PRESET_IDS].sort()).toEqual(['direct', 'dispatch', 'reverse'])
    expect(RETIRED_PRESET_IDS).toContain('swarm')
    expect(existsSync(join(bundledPresetsRoot(), 'swarm', 'preset.yml'))).toBe(false)
    const yml = readFileSync(join(bundledPresetsRoot(), 'dispatch', 'agent.cordis.yml'), 'utf8')
    expect(yml).toContain('@eddyskywalker/dsh-chatgpt-subscription/swarm-board')
    expect(yml).not.toContain('      - swarm_board')
    for (const preset of [DISPATCH_PRESET, resolveDispatchPreset(() => true), DIRECT_PRESET, REVERSE_PRESET]) {
      expect(preset.plugins.filter(row => row.id === 'swarm-board')).toHaveLength(preset.id === 'dispatch' ? 1 : 0)
    }
  })
  it('uses Dispatch only for builders with remaining depth and Direct for every leaf', () => {
    const state = openSwarm(undefined, { sessionId: 'root', now: 0, goal: 'goal', limits: { maxDepth: 2, maxActiveMembers: 2 },
      tasks: [{ title: 'work', brief: 'implement' }], criteria: [{ text: 'done' }] })
    expect(workerPreset(1, state, 'builder')).toEqual({ agentPreset: 'dispatch', nestedAllowed: true })
    expect(workerPreset(2, state, 'builder')).toEqual({ agentPreset: 'direct', nestedAllowed: false })
    for (const role of ['scout', 'critic'] as const) expect(workerPreset(1, state, role).agentPreset).toBe('direct')
  })
})
