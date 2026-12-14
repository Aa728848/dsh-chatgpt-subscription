import { describe, expect, it } from 'vitest'
import { reverseMcpCapability } from '../../src/host/runtime/reverse/capability-guard.ts'
import { reverseRoleGuard } from '../../src/host/runtime/reverse/index.ts'

const allPermissions = ['target-execute', 'debugger-write', 'analysis-database-write', 'target-patch', 'network-egress'] as const

describe('reverse MCP capability guard', () => {
  it('allows proven read-only operations and maps sensitive operations to explicit permissions', () => {
    expect(reverseMcpCapability('mcp__ghidra__decompile_function')).toBeUndefined()
    expect(reverseMcpCapability('mcp__ghidra__ghidra_list_functions')).toBeUndefined()
    expect(reverseMcpCapability('mcp__ida__rename_function')).toBe('analysis-database-write')
    expect(reverseMcpCapability('mcp__ghidra__patch_bytes')).toBe('target-patch')
    expect(reverseMcpCapability('mcp__x64__set_breakpoint')).toBe('debugger-write')
    expect(reverseMcpCapability('mcp__runtime__run_target')).toBe('target-execute')
    expect(reverseMcpCapability('mcp__recon__upload_sample')).toBe('network-egress')
  })

  it('fails closed for arbitrary scripting, raw commands and unknown operations', () => {
    for (const name of ['mcp__ghidra__run_pyghidra_script', 'mcp__ida__py_eval', 'mcp__x64__execute_command', 'mcp__x__mystery']) {
      expect(reverseMcpCapability(name)).toBe('unknown')
    }
  })

  it('enforces scope permissions without confusing them with shell authorization', () => {
    const session = { id: 'root', header: { delegationDepth: 0 } }
    const scopeFor = () => ({ authorization: 'test', roots: [], resources: [], deny: [], permissions: allPermissions })
    expect(reverseRoleGuard({ name: 'mcp__ghidra__decompile', agent: { session } }, undefined, () => undefined)).toBeUndefined()
    expect(reverseRoleGuard({ name: 'mcp__ida__rename_function', agent: { session } }, undefined, () => undefined))
      .toContain('SCOPE_PERMISSION_DENIED')
    expect(reverseRoleGuard({ name: 'mcp__ida__rename_function', agent: { session } }, undefined, scopeFor)).toBeUndefined()
    expect(reverseRoleGuard({ name: 'mcp__x__mystery', agent: { session } }, undefined, scopeFor))
      .toContain('SCOPE_CAPABILITY_UNKNOWN')
    expect(reverseRoleGuard({ name: 'bash', agent: { session } }, undefined, () => undefined)).toBeUndefined()
  })
})
