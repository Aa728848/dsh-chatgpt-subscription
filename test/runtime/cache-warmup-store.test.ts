import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CacheWarmupStoreError, type PreviewBudget } from '../../src/host/runtime/cache-warmup/contracts.ts'
import { projectToolResult } from '../../src/host/runtime/cache-warmup/projection.ts'
import { FileResultReferenceStore, formatResultRefId } from '../../src/host/runtime/cache-warmup/store.ts'

const roots: string[] = []

async function makeRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-cache-warmup-store-'))
  roots.push(root)
  return root
}

async function removeEntries(directory: string): Promise<void> {
  let entries
  try {
    entries = await fs.readdir(directory, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name)
    const stats = await fs.lstat(full).catch(() => undefined)
    if (stats === undefined || stats.isSymbolicLink()) {
      await fs.rm(full, { force: true }).catch(() => undefined)
      continue
    }
    if (stats.isDirectory()) await removeEntries(full)
    else await fs.rm(full, { force: true }).catch(() => undefined)
  }
  await fs.rmdir(directory).catch(() => undefined)
}

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop()
    if (root !== undefined) await removeEntries(root)
  }
})

async function storeError(promise: Promise<unknown>): Promise<CacheWarmupStoreError> {
  try {
    await promise
  } catch (error) {
    return error as CacheWarmupStoreError
  }
  throw new Error('expected the store call to reject')
}

function shellFailureLog(): string {
  const lines = ['$ npm run build']
  for (let index = 0; index < 60; index += 1) lines.push(`[build] compiled module ${index}`)
  lines.push('src/a.ts(12,3): error TS2322: Type string is not assignable to number')
  lines.push('src/b.ts(4,9): error TS1005: ; expected')
  lines.push('npm ERR! code ELIFECYCLE')
  lines.push('[exit code: 1]')
  return lines.join('\n')
}

const PREVIEW_BUDGET: PreviewBudget = { maxChars: 700, warmup: true, consecutiveHits: 0, hitRatio: 0 }

describe('FileResultReferenceStore 内容寻址与幂等', () => {
  it('refId 是 ref://<session>/<sha256>，文件内容与原文逐字相同', async () => {
    const root = await makeRoot()
    const store = new FileResultReferenceStore({ rootDir: root })
    const content = '失败日志\n第二行：中文与 emoji 🙂'
    const reference = await store.put({ sessionId: 'session-a', content })

    const digest = createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex')
    expect(reference.refId).toBe(`ref://session-a/${digest}`)
    expect(reference.refId).toBe(formatResultRefId('session-a', digest))
    expect(reference.bytes).toBe(Buffer.byteLength(content, 'utf8'))
    expect(reference.chars).toBe(content.length)
    expect(reference.created).toBe(true)

    const file = path.join(root, 'session-a', `${digest}.txt`)
    expect(await fs.readFile(file, 'utf8')).toBe(content)
  })

  it('put 幂等：同内容不重写正文、不新增副本，并刷新最近使用时间', async () => {
    const root = await makeRoot()
    let clock = Date.now()
    const store = new FileResultReferenceStore({ rootDir: root, now: () => clock })
    const content = 'x'.repeat(200)

    const first = await store.put({ sessionId: 'session-a', content })
    const file = path.join(root, 'session-a', `${first.digest}.txt`)
    const before = await fs.stat(file)
    clock += 5_000
    const second = await store.put({ sessionId: 'session-a', content })
    const after = await fs.stat(file)

    expect(second.refId).toBe(first.refId)
    expect(second.created).toBe(false)
    expect(after.mtimeMs).toBeGreaterThan(before.mtimeMs)
    expect(await fs.readFile(file, 'utf8')).toBe(content)
    expect(await fs.readdir(path.join(root, 'session-a'))).toEqual([`${first.digest}.txt`])
  })

  it('原子写入：目录里没有留下临时文件', async () => {
    const root = await makeRoot()
    const store = new FileResultReferenceStore({ rootDir: root })
    await store.put({ sessionId: 'session-a', content: 'file A' })
    await store.put({ sessionId: 'session-a', content: 'file B' })
    const names = await fs.readdir(path.join(root, 'session-a'))
    expect(names.some((name) => name.includes('.tmp.'))).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('宿主侧文件权限是 0600', async () => {
    const root = await makeRoot()
    const store = new FileResultReferenceStore({ rootDir: root })
    const reference = await store.put({ sessionId: 'session-a', content: 'secret' })
    const stats = await fs.stat(path.join(root, 'session-a', `${reference.digest}.txt`))
    expect(stats.mode & 0o777).toBe(0o600)
  })

  it('拒绝非法 session id（挡住路径穿越）', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    expect((await storeError(store.put({ sessionId: '../etc', content: 'x' }))).code).toBe('SESSION_INVALID')
    expect((await storeError(store.put({ sessionId: '', content: 'x' }))).code).toBe('SESSION_INVALID')
  })
})

describe('FileResultReferenceStore 上限与淘汰', () => {
  it('单结果超限直接拒绝，且不建目录', async () => {
    const root = await makeRoot()
    const store = new FileResultReferenceStore({ rootDir: root, maxResultBytes: 32 })
    expect((await storeError(store.put({ sessionId: 'session-a', content: 'x'.repeat(64) }))).code).toBe(
      'RESULT_TOO_LARGE',
    )
    await expect(fs.readdir(path.join(root, 'session-a'))).rejects.toThrow()
  })

  it('session 超限只淘汰最旧的具体文件，其他引用仍可读', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot(), maxSessionBytes: 120 })
    const first = await store.put({ sessionId: 'session-a', content: 'a'.repeat(40) })
    await new Promise((resolve) => setTimeout(resolve, 15))
    const second = await store.put({ sessionId: 'session-a', content: 'b'.repeat(40) })
    await new Promise((resolve) => setTimeout(resolve, 15))
    const third = await store.put({ sessionId: 'session-a', content: 'c'.repeat(40) })
    await new Promise((resolve) => setTimeout(resolve, 15))
    const fourth = await store.put({ sessionId: 'session-a', content: 'd'.repeat(40) })

    expect((await storeError(store.page({ sessionId: 'session-a', refId: first.refId }))).code).toBe(
      'RESULT_NOT_FOUND',
    )
    for (const reference of [second, third, fourth]) {
      expect((await store.page({ sessionId: 'session-a', refId: reference.refId })).complete).toBe(true)
    }
    const remaining = await fs.readdir(path.join(store.rootDir(), 'session-a'))
    expect(remaining).toHaveLength(3)
  })
})

describe('FileResultReferenceStore 全局留存', () => {
  it('总预算跨会话淘汰最久未使用的具体文件', async () => {
    let clock = Date.now()
    const root = await makeRoot()
    const store = new FileResultReferenceStore({ rootDir: root, maxTotalBytes: 100, now: () => clock })
    const oldest = await store.put({ sessionId: 'session-a', content: 'a'.repeat(40) })
    clock += 1_000
    const kept = await store.put({ sessionId: 'session-b', content: 'b'.repeat(40) })
    clock += 1_000
    const newest = await store.put({ sessionId: 'session-c', content: 'c'.repeat(40) })

    expect((await storeError(store.page({ sessionId: 'session-a', refId: oldest.refId }))).code).toBe('RESULT_NOT_FOUND')
    expect((await store.page({ sessionId: 'session-b', refId: kept.refId })).complete).toBe(true)
    expect((await store.page({ sessionId: 'session-c', refId: newest.refId })).complete).toBe(true)
    expect((await fs.readdir(root)).sort()).toEqual(['session-b', 'session-c'])
  })

  it('过期整个闲置会话，保留最近写入和补读过的结果', async () => {
    let clock = Date.now()
    const root = await makeRoot()
    const store = new FileResultReferenceStore({ rootDir: root, idleRetentionMs: 60_000, now: () => clock })
    const idle = await store.put({ sessionId: 'session-idle', content: 'idle result' })
    clock += 90_000
    const active = await store.put({ sessionId: 'session-active', content: 'active result' })
    expect((await store.page({ sessionId: 'session-active', refId: active.refId })).complete).toBe(true)
    clock += 30_000

    await store.maintain()

    expect((await storeError(store.page({ sessionId: 'session-idle', refId: idle.refId }))).code).toBe('RESULT_NOT_FOUND')
    expect((await store.page({ sessionId: 'session-active', refId: active.refId })).complete).toBe(true)
    expect(await fs.readdir(root)).toEqual(['session-active'])
  })

  it('只靠补读也能续期，不会把仍在使用的旧结果当闲置回收', async () => {
    let clock = Date.now()
    const store = new FileResultReferenceStore({ rootDir: await makeRoot(), idleRetentionMs: 60_000, now: () => clock })
    const reference = await store.put({ sessionId: 'session-a', content: 'still useful' })
    clock += 90_000

    await store.page({ sessionId: 'session-a', refId: reference.refId })
    clock += 30_000
    await store.maintain()

    expect((await store.page({ sessionId: 'session-a', refId: reference.refId })).complete).toBe(true)
  })

  it('拒绝超过整个仓库预算的单条结果，且不创建会话目录', async () => {
    const root = await makeRoot()
    const store = new FileResultReferenceStore({ rootDir: root, maxTotalBytes: 16 })
    expect((await storeError(store.put({ sessionId: 'session-a', content: 'x'.repeat(32) }))).code).toBe('STORE_FULL')
    await expect(fs.readdir(path.join(root, 'session-a'))).rejects.toThrow()
  })

  it('清扫超龄的自身写入临时文件，保留仍在宽限期内的文件', async () => {
    const root = await makeRoot()
    const directory = path.join(root, 'session-a')
    await fs.mkdir(directory, { recursive: true })
    const old = path.join(directory, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.1.1.tmp.')
    const young = path.join(directory, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.1.2.tmp.')
    await fs.writeFile(old, 'partial old write', 'utf8')
    await fs.writeFile(young, 'active write', 'utf8')
    const previous = new Date(Date.now() - 11 * 60 * 1000)
    await fs.utimes(old, previous, previous)
    const store = new FileResultReferenceStore({ rootDir: root })

    await store.maintain()

    await expect(fs.stat(old)).rejects.toThrow()
    await expect(fs.stat(young)).resolves.toBeDefined()
  })
})

describe('FileResultReferenceStore 归属与生命周期', () => {
  it('越权读取给出明确错误，且不泄露另一个 session 的内容或存在性', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const other = await store.put({ sessionId: 'session-b', content: '机密内容：别的会话的原文' })
    const error = await storeError(store.page({ sessionId: 'session-a', refId: other.refId }))
    expect(error).toBeInstanceOf(CacheWarmupStoreError)
    expect(error.code).toBe('SESSION_MISMATCH')
    expect(error.message).not.toContain('机密内容')
    expect(error.message).not.toContain('session-b')
  })

  it('非法引用形状被拒绝', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    expect((await storeError(store.page({ sessionId: 'session-a', refId: 'ref://session-a/nothex' }))).code).toBe(
      'REFERENCE_INVALID',
    )
    expect((await storeError(store.page({ sessionId: 'session-a', refId: 'file:///etc/passwd' }))).code).toBe(
      'REFERENCE_INVALID',
    )
  })

  it('release 后缺页返回明确错误；重复 release 返回 false', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const reference = await store.put({ sessionId: 'session-a', content: 'to be released' })
    expect(await store.release({ sessionId: 'session-a', refId: reference.refId })).toBe(true)
    expect(await store.release({ sessionId: 'session-a', refId: reference.refId })).toBe(false)
    expect((await storeError(store.page({ sessionId: 'session-a', refId: reference.refId }))).code).toBe(
      'RESULT_NOT_FOUND',
    )
  })

  it('过期后 page 报 RESULT_EXPIRED，而已经进入历史的 preview 逐字不变', async () => {
    let clock = Date.now()
    const store = new FileResultReferenceStore({
      rootDir: await makeRoot(),
      ttlMs: 1_000,
      now: () => clock,
    })
    const content = shellFailureLog()
    const projected = await projectToolResult({
      toolName: 'bash',
      sessionId: 'session-a',
      content,
      budget: PREVIEW_BUDGET,
      store,
    })
    expect(projected.changed).toBe(true)
    expect(projected.refId).toBeDefined()
    const frozen = JSON.stringify(projected)

    // 文件 mtime 一定不早于 clock 初值，所以必须跨过 TTL 并且留足余量。
    clock += 60_000
    expect((await storeError(store.page({ sessionId: 'session-a', refId: projected.refId! }))).code).toBe(
      'RESULT_EXPIRED',
    )
    expect(JSON.stringify(projected)).toBe(frozen)
    expect(projected.preview).toContain(projected.refId!)
  })
})

describe('FileResultReferenceStore 字节安全分页', () => {
  it('多字节内容逐页取回，拼起来等于原文，任何一页都不切坏字符', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = ['中文标题🙂', '🙂'.repeat(30), '尾部行\n'.repeat(20)].join('\n')
    const reference = await store.put({ sessionId: 'session-a', content })
    const decoder = new TextDecoder('utf-8', { fatal: true })

    let offset = 0
    let assembled = ''
    let pages = 0
    for (;;) {
      const page = await store.page({
        sessionId: 'session-a',
        refId: reference.refId,
        offset,
        limit: 3,
        maxBytes: 9,
      })
      expect(page.mode).toBe('text')
      expect(decoder.decode(Buffer.from(page.content, 'utf8'))).toBe(page.content)
      expect(page.content).not.toContain('\uFFFD')
      assembled += page.content
      pages += 1
      expect(pages).toBeLessThan(400)
      if (page.complete) {
        expect(page.nextOffset).toBeNull()
        expect(page.omitted.reason).toBe('none')
        expect(page.omitted.chars).toBe(0)
        break
      }
      expect(page.nextOffset).toBeGreaterThan(offset)
      expect(page.omitted.chars).toBeGreaterThan(0)
      offset = page.nextOffset!
    }
    expect(assembled).toBe(content)
  })

  it('offset 必须落在字符边界上，越界给出明确错误', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = '中文内容'
    const reference = await store.put({ sessionId: 'session-a', content })
    const totalBytes = Buffer.byteLength(content, 'utf8')

    const invalidStart = await storeError(store.page({ sessionId: 'session-a', refId: reference.refId, offset: 1 }))
    expect(invalidStart.code).toBe('OFFSET_INVALID')
    expect(invalidStart.message).toContain('retry at byte offset 0')

    const invalidMid = await storeError(store.page({ sessionId: 'session-a', refId: reference.refId, offset: 5 }))
    expect(invalidMid.code).toBe('OFFSET_INVALID')
    expect(invalidMid.message).toContain('retry at byte offset 3')

    const outOfRange = await storeError(store.page({ sessionId: 'session-a', refId: reference.refId, offset: totalBytes + 1 }))
    expect(outOfRange.code).toBe('OFFSET_OUT_OF_RANGE')
    expect(outOfRange.message).toContain(`0..${totalBytes}`)
    const end = await store.page({ sessionId: 'session-a', refId: reference.refId, offset: totalBytes })
    expect(end.content).toBe('')
    expect(end.complete).toBe(true)
  })

  it('maxBytes 小于一个字符时也整字符返回，不切坏', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const reference = await store.put({ sessionId: 'session-a', content: '中文内容' })
    const page = await store.page({ sessionId: 'session-a', refId: reference.refId, limit: 1, maxBytes: 1 })
    expect(page.content).toBe('中')
    expect(page.complete).toBe(false)
    expect(page.omitted.reason).toBe('bytes')
  })

  it('limit 默认 64、上限 512，maxBytes 默认 16384、上限 25600', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const reference = await store.put({ sessionId: 'session-a', content: 'line\n'.repeat(10) })
    const defaults = await store.page({ sessionId: 'session-a', refId: reference.refId })
    expect(defaults.limit).toBe(64)
    expect(defaults.maxBytes).toBe(16_384)
    const capped = await store.page({
      sessionId: 'session-a',
      refId: reference.refId,
      limit: 10_000,
      maxBytes: 10_000_000,
    })
    expect(capped.limit).toBe(512)
    expect(capped.maxBytes).toBe(25_600)
  })

  it('单行 minified JSON（仅含转义 \\n，无真实换行）：按逻辑转义换行受 limit 行数约束，且拼合后与原文逐字相等', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const lines = Array.from({ length: 10 }, (_, idx) => `line-${idx} literal-escaped-\\\\n-stay`)
    const minifiedJson = JSON.stringify({ exitCode: 1, stdout: lines.join('\n') })
    expect(minifiedJson.includes('\n')).toBe(false)
    expect(minifiedJson.includes('\\n')).toBe(true)

    const reference = await store.put({ sessionId: 'session-a', content: minifiedJson })
    const p1 = await store.page({ sessionId: 'session-a', refId: reference.refId, limit: 4 })
    expect(p1.complete).toBe(false)
    expect(p1.omitted.reason).toBe('lines')
    expect(p1.omitted.lines).toBe(6)

    const p2 = await store.page({ sessionId: 'session-a', refId: reference.refId, offset: p1.nextOffset!, limit: 4 })
    expect(p2.complete).toBe(false)
    expect(p2.omitted.lines).toBe(2)

    const p3 = await store.page({ sessionId: 'session-a', refId: reference.refId, offset: p2.nextOffset!, limit: 4 })
    expect(p3.complete).toBe(true)
    expect(p3.nextOffset).toBeNull()
    expect(p1.content + p2.content + p3.content).toBe(minifiedJson)
  })
})

describe('FileResultReferenceStore 文本字面量 query 定位', () => {
  it('按关键词跳到匹配行行首，返回 matched/matchOffset，并支持用 nextOffset 续搜下一处匹配', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const lines = [
      '001 中文前缀日志开始',
      ...Array.from({ length: 12 }, (_, idx) => `00${idx + 2} 普通输出行 ${idx}`),
      '014 发现目标 CONTRACT_ALPHA 在这里',
      '015 紧随其后的上下文行',
      '016 再隔一行',
      '017 第二处命中 CONTRACT_ALPHA 结尾',
      '018 收尾行',
    ]
    const content = lines.join('\n')
    const reference = await store.put({ sessionId: 'session-a', content })

    const first = await store.page({
      sessionId: 'session-a',
      refId: reference.refId,
      query: 'CONTRACT_ALPHA',
      limit: 2,
    })
    expect(first.matched).toBe(true)
    expect(first.matchOffset).toBe(Buffer.byteLength(content.slice(0, content.indexOf('CONTRACT_ALPHA')), 'utf8'))
    expect(first.offset).toBe(Buffer.byteLength(content.slice(0, content.indexOf('014 发现目标')), 'utf8'))
    expect(first.content).toBe('014 发现目标 CONTRACT_ALPHA 在这里\n015 紧随其后的上下文行\n')
    expect(first.complete).toBe(false)
    expect(first.nextOffset).toBeGreaterThan(first.matchOffset!)

    const second = await store.page({
      sessionId: 'session-a',
      refId: reference.refId,
      offset: first.nextOffset!,
      query: 'CONTRACT_ALPHA',
      limit: 2,
    })
    expect(second.matched).toBe(true)
    expect(second.content).toBe('017 第二处命中 CONTRACT_ALPHA 结尾\n018 收尾行')
    expect(second.complete).toBe(true)
    expect(second.nextOffset).toBeNull()

    const third = await store.page({
      sessionId: 'session-a',
      refId: reference.refId,
      offset: first.matchOffset! + 'CONTRACT_ALPHA'.length,
      query: 'NON_EXISTENT',
    })
    expect(third.matched).toBe(false)
    expect(third.matchOffset).toBeUndefined()
    expect(third.content).toBe('')
    expect(third.complete).toBe(true)
    expect(third.nextOffset).toBeNull()
  })

  it('单行超长文本命中后段时 Anchor Guard 保证命中词落在本页且不切坏 UTF-8 字符', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const prefix = '中'.repeat(10_000)
    const content = `${prefix}TARGET_NEEDLE_HERE${'🙂'.repeat(1000)}`
    const reference = await store.put({ sessionId: 'session-a', content })
    const decoder = new TextDecoder('utf-8', { fatal: true })

    const page = await store.page({
      sessionId: 'session-a',
      refId: reference.refId,
      query: 'TARGET_NEEDLE_HERE',
      maxBytes: 4096,
    })
    expect(page.matched).toBe(true)
    expect(page.matchOffset).toBe(Buffer.byteLength(prefix, 'utf8'))
    expect(page.offset).toBeGreaterThan(0)
    expect(page.offset).toBeLessThanOrEqual(page.matchOffset!)
    expect(page.content).toContain('TARGET_NEEDLE_HERE')
    expect(decoder.decode(Buffer.from(page.content, 'utf8'))).toBe(page.content)
    expect(page.nextOffset).toBeGreaterThan(page.matchOffset!)
  })

  it('单行 minified JSON（转义 \\n）下也能对齐逻辑行首', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const minifiedJson = JSON.stringify({
      stdout: ['alpha', 'beta literal-\\\\n-kept', 'gamma NEEDLE_HIT', 'delta'].join('\n'),
    })
    const reference = await store.put({ sessionId: 'session-a', content: minifiedJson })

    const page = await store.page({
      sessionId: 'session-a',
      refId: reference.refId,
      query: 'NEEDLE_HIT',
      limit: 1,
    })
    expect(page.matched).toBe(true)
    expect(page.content).toBe('gamma NEEDLE_HIT\\n')
  })

  it('未命中返回 matched:false 空页；空 query 或与结构化参数混用报 QUERY_INVALID', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const textRef = await store.put({ sessionId: 'session-a', content: 'hello\nworld' })
    const miss = await store.page({ sessionId: 'session-a', refId: textRef.refId, query: 'WORLD' })
    expect(miss.matched).toBe(false)
    expect(miss.content).toBe('')
    expect(miss.complete).toBe(true)
    expect(miss.nextOffset).toBeNull()

    expect((await storeError(store.page({ sessionId: 'session-a', refId: textRef.refId, query: '' }))).code).toBe(
      'QUERY_INVALID',
    )

    const structuredRef = await store.put({ sessionId: 'session-a', content: '{"a":1}\n{"a":2}' })
    expect(
      (await storeError(store.page({
        sessionId: 'session-a',
        refId: structuredRef.refId,
        query: '1',
        fields: ['a'],
      }))).code,
    ).toBe('QUERY_INVALID')
    expect(
      (await storeError(store.page({
        sessionId: 'session-a',
        refId: structuredRef.refId,
        query: '1',
        equals: { a: '1' },
      }))).code,
    ).toBe('QUERY_INVALID')
  })
})

describe('FileResultReferenceStore 结构化分页', () => {
  const rows = [
    { id: 1, level: 'error', message: 'boom one' },
    { id: 2, level: 'warn', message: 'careful' },
    { id: 3, level: 'error', message: 'boom two' },
    { id: 4, level: 'info', message: 'fine' },
    { id: 5, level: 'error', message: 'boom three' },
  ]
  const content = rows.map((row) => JSON.stringify(row)).join('\n')

  it('fields + equals 过滤，分页信息显式（complete/nextOffset/omitted）', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const reference = await store.put({ sessionId: 'session-a', content })

    const first = await store.page({
      sessionId: 'session-a',
      refId: reference.refId,
      fields: ['level'],
      equals: { level: 'error' },
      limit: 2,
    })
    expect(first.mode).toBe('structured')
    expect(first.fields).toEqual(['level'])
    expect(first.totalRows).toBe(5)
    expect(first.matchedRows).toBe(3)
    expect(first.complete).toBe(false)
    expect(first.nextOffset).toBe(2)
    expect(first.omitted.reason).toBe('rows')
    expect(first.omitted.rows).toBe(1)
    expect(first.content.split('\n').map((line) => JSON.parse(line))).toEqual([
      { level: 'error' },
      { level: 'error' },
    ])

    const second = await store.page({
      sessionId: 'session-a',
      refId: reference.refId,
      fields: ['level'],
      equals: { level: 'error' },
      offset: 2,
      limit: 2,
    })
    expect(second.complete).toBe(true)
    expect(second.nextOffset).toBeNull()
    expect(second.content.split('\n').map((line) => JSON.parse(line))).toEqual([{ level: 'error' }])
  })

  it('未知字段与不可解析内容都明确报错，而不是悄悄退回文本分页', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const structured = await store.put({ sessionId: 'session-a', content })
    expect(
      (await storeError(store.page({ sessionId: 'session-a', refId: structured.refId, fields: ['nope'] }))).code,
    ).toBe('FIELD_UNKNOWN')
    expect(
      (await storeError(store.page({ sessionId: 'session-a', refId: structured.refId, equals: { nope: 'x' } }))).code,
    ).toBe('FIELD_UNKNOWN')

    const prose = await store.put({
      sessionId: 'session-a',
      content: '这是一段普通说明。\n没有任何表格结构。\n也没有 JSON。',
    })
    expect(
      (await storeError(store.page({ sessionId: 'session-a', refId: prose.refId, fields: ['level'] }))).code,
    ).toBe('NOT_STRUCTURED')
  })

  it('结构化行 offset 越界给出明确错误', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const reference = await store.put({ sessionId: 'session-a', content })
    // 用 fields 进入结构化模式：offset 此时是（过滤后的）行下标，而不是字节偏移。
    expect(
      (await storeError(store.page({ sessionId: 'session-a', refId: reference.refId, offset: 99, fields: ['id'] }))).code,
    ).toBe('OFFSET_OUT_OF_RANGE')
  })
})

describe('FileResultReferenceStore 零参构造', () => {
  it('不传任何选项也能构造，根目录落在 <DSH_HOME>/storages/cache-warmup', async () => {
    const store = new FileResultReferenceStore()
    const home = process.env.DSH_HOME
    expect(home).toBeTruthy()
    expect(store.rootDir()).toBe(path.join(home!, 'storages', 'cache-warmup'))
  })

  it('purgeSession 仅删除目标会话目录，不存在返回 false，非法 ID 抛 SESSION_INVALID', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const kept = await store.put({ sessionId: 'session-keep', content: 'keep me' })
    const gone = await store.put({ sessionId: 'session-gone', content: 'delete me' })

    expect(await store.purgeSession('session-gone')).toBe(true)
    expect(await store.purgeSession('session-gone')).toBe(false)
    expect((await storeError(store.page({ sessionId: 'session-gone', refId: gone.refId }))).code).toBe('RESULT_NOT_FOUND')
    expect((await store.page({ sessionId: 'session-keep', refId: kept.refId })).content).toBe('keep me')
    expect((await storeError(store.purgeSession('../escape'))).code).toBe('SESSION_INVALID')
  })
})
