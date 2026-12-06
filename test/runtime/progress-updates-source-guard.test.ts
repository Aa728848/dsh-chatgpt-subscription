import { describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import { inject as pluginInject } from '../../src/index.ts'

describe('源码纪律：src/index.ts 不直读 inject 之外的服务', () => {
  const BUILTINS = new Set([
    'effect', 'on', 'get', 'emit', 'inject', 'set', 'logger', 'scope', 'fiber',
  ])

  it('只通过 ctx.get() 取可选服务', async () => {
    const source = await fs.readFile(new URL('../../src/index.ts', import.meta.url), 'utf8')
    const scoped = [...source.matchAll(/\bctx\.inject\(\s*\[([^\]]*)\]/g)]
      .flatMap(match => [...match[1]!.matchAll(/'([^']+)'|"([^"]+)"/g)].map(q => q[1] ?? q[2]!))
    const allowed = new Set<string>([...pluginInject, ...scoped, ...BUILTINS])
    const accessed = [...source.matchAll(/\bctx\.([a-zA-Z_$][\w$]*)/g)].map(match => match[1]!)
    const illegal = [...new Set(accessed)].filter(key => !allowed.has(key))
    expect(illegal).toEqual([])
  })

  it('白名单本身是对的：inject 里列的就是插件真正依赖的服务', () => {
    expect(pluginInject).toContain('tools')
    // 进展更新用到的两个可选服务绝不能出现在 inject 里：它们随 harness 是否装
    // agent-loop 而定，写进去会让插件在没有它们的宿主上挂不上。
    expect(pluginInject).not.toContain('sessions')
    expect(pluginInject).not.toContain('sessionProjections')
    expect(pluginInject).not.toContain('systemPrompt')
  })

  it('进展更新子模块同样不直读属性：可选服务一律 ctx.get()', async () => {
    const source = await fs.readFile(new URL('../../src/host/runtime/progress-updates/index.ts', import.meta.url), 'utf8')
    const accessed = [...source.matchAll(/\bctx\.([a-zA-Z_$][\w$]*)/g)].map(match => match[1]!)
    const illegal = [...new Set(accessed)].filter(key => !BUILTINS.has(key))
    expect(illegal).toEqual([])
  })
})
