import { createHash } from 'node:crypto'
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { computeFrontier } from '../../src/host/runtime/reverse/frontier.ts'
import { artifactIdFromSha, actionId } from '../../src/host/runtime/reverse/ids.ts'
import { classifyArtifact, indexArtifact } from '../../src/host/runtime/reverse/indexer.ts'
import { normalizeReverseLocation, recommendedSkillForFormat, reverseLocationKey } from '../../src/host/runtime/reverse/tool-contract.ts'
import { emptyReverseState, type ReverseGoal, type ReverseNode } from '../../src/host/runtime/reverse/types.ts'

const digest = 'AB'.repeat(32)
const goal: ReverseGoal = {
  text: 'inspect the artifact',
  acceptance: 'record format and entry points',
  engagement: 'reverse',
  criteria: [{ id: 'criterion:goal', text: 'record format and entry points', required: true }],
}

function artifactNode(attrs: Readonly<Record<string, unknown>>): ReverseNode {
  return {
    id: `artifact:sha256:${digest.toLowerCase()}`,
    kind: 'Artifact',
    key: 'sample.bin',
    label: 'sample.bin',
    status: 'queued',
    attrs: { cell: 'root', ...attrs },
    evidenceIds: [],
    revision: 1,
  }
}

function elfX64(): Buffer {
  const buffer = Buffer.alloc(64)
  buffer[0] = 0x7f
  buffer.write('ELF', 1, 'ascii')
  buffer[4] = 2
  buffer[5] = 1
  buffer[6] = 1
  buffer.writeUInt16LE(62, 18)
  return buffer
}

function peHeader(cli: boolean, pe32Plus = false): { readonly header: Buffer<ArrayBuffer>, readonly pe: Buffer<ArrayBuffer> } {
  const header = Buffer.alloc(64)
  header.write('MZ', 0, 'ascii')
  const pe = Buffer.alloc(pe32Plus ? 320 : 304)
  pe.write('PE\0\0', 0, 'ascii')
  pe.writeUInt16LE(0x8664, 4)
  pe.writeUInt16LE(pe32Plus ? 0x20b : 0x10b, 24)
  const countOffset = 24 + (pe32Plus ? 108 : 92)
  pe.writeUInt32LE(15, countOffset)
  if (cli) {
    const directory = 24 + (pe32Plus ? 112 : 96) + 14 * 8
    pe.writeUInt32LE(0x2000, directory)
    pe.writeUInt32LE(0x48, directory + 4)
  }
  return { header, pe }
}

const created: string[] = []

afterEach(async () => {
  for (const path of created.splice(0)) {
    try { await unlink(path) } catch { }
  }
})

describe('reverse location contract', () => {
  it('normalizes a sha256 prefix, digest case and optional module without changing location identity', () => {
    const normalized = normalizeReverseLocation({
      artifactSha256: `  SHA256:${digest}  `,
      space: 'va',
      value: '0x00401000',
      module: ' sample.exe ',
    })
    expect(normalized).toEqual({
      artifactSha256: digest.toLowerCase(),
      space: 'va',
      value: '0x401000',
      module: 'sample.exe',
    })
    expect(reverseLocationKey({
      artifactSha256: digest.toLowerCase(),
      space: 'va',
      value: '4198400',
      module: 'sample.exe',
    })).toBe(`${digest.toLowerCase()}|va|sample.exe|0x401000`)
  })

  it('canonicalizes hexadecimal and decimal addresses in every numeric space', () => {
    for (const space of ['va', 'rva', 'file-offset', 'managed-token', 'dex-offset'] as const) {
      const hex = normalizeReverseLocation({ artifactSha256: digest, space, value: '0x000A' })
      const decimal = normalizeReverseLocation({ artifactSha256: digest, space, value: '10' })
      expect(hex.value).toBe('0xa')
      expect(decimal.value).toBe('0xa')
      expect(reverseLocationKey(hex)).toBe(reverseLocationKey(decimal))
    }
  })

  it('preserves symbol case while separating symbol and numeric spaces', () => {
    const upper = normalizeReverseLocation({ artifactSha256: digest, space: 'symbol', value: 'Main' })
    const lower = normalizeReverseLocation({ artifactSha256: digest, space: 'symbol', value: 'main' })
    expect(upper.value).toBe('Main')
    expect(reverseLocationKey(upper)).not.toBe(reverseLocationKey(lower))
    expect(reverseLocationKey({ artifactSha256: digest, space: 'va', value: '0xa' }))
      .not.toBe(reverseLocationKey({ artifactSha256: digest, space: 'rva', value: '0xa' }))
  })

  it('excludes size from the location key but retains it on the normalized location', () => {
    const base = { artifactSha256: digest, space: 'file-offset' as const, value: '0x20' }
    const absent = normalizeReverseLocation(base)
    const small = normalizeReverseLocation({ ...base, size: 4 })
    const large = normalizeReverseLocation({ ...base, size: 4096 })
    expect(reverseLocationKey(base)).toBe(reverseLocationKey(small))
    expect(reverseLocationKey(small)).toBe(reverseLocationKey(large))
    expect(small.size).toBe(4)
    expect(large.size).toBe(4096)
    expect(absent.size).toBeUndefined()
  })

  it('rejects malformed digests, addresses and unsafe or negative sizes', () => {
    for (const artifactSha256 of ['', '0'.repeat(63), 'g'.repeat(64), `sha1:${digest}`]) {
      expect(() => normalizeReverseLocation({ artifactSha256, space: 'va', value: '0x10' }))
        .toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }))
    }
    for (const value of ['', '0x', '-1', '0x-1', '1.5']) {
      expect(() => normalizeReverseLocation({ artifactSha256: digest, space: 'va', value }))
        .toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }))
    }
    for (const size of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.POSITIVE_INFINITY]) {
      expect(() => normalizeReverseLocation({ artifactSha256: digest, space: 'va', value: '0x10', size }))
        .toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }))
    }
    expect(normalizeReverseLocation({ artifactSha256: digest, space: 'va', value: '0x10', size: 0 }).size).toBe(0)
  })

  it('recommends a skill from the artifact format', () => {
    for (const format of ['pe', 'elf', 'mach-o']) expect(recommendedSkillForFormat(format)).toBe('native-static')
    for (const format of ['apk', 'dex']) expect(recommendedSkillForFormat(format)).toBe('managed-mobile')
    for (const format of ['zip', 'unknown', undefined, 'PE', 42]) expect(recommendedSkillForFormat(format)).toBe('reverse-triage')
  })
})

describe('reverse artifact classification', () => {
  it('classifies bounded ELF x86-64, PE native, PE/CLI, DEX, APK and plain ZIP headers', () => {
    expect(classifyArtifact(elfX64())).toEqual({ format: 'elf', architecture: 'x86-64', endianness: 'little', managed: false, limitations: [] })

    const native = peHeader(false)
    expect(classifyArtifact(native.header, native.pe)).toMatchObject({ format: 'pe', architecture: 'x86-64', managed: false })

    const cli = peHeader(true)
    expect(classifyArtifact(cli.header, cli.pe)).toMatchObject({ format: 'pe', architecture: 'x86-64', managed: true })

    const dex = Buffer.from('dex\n035\0', 'ascii')
    expect(classifyArtifact(dex)).toEqual({ format: 'dex', architecture: 'dalvik', endianness: 'little', managed: true, limitations: [] })

    const zipHeader = Buffer.from([0x50, 0x4b, 0x03, 0x04])
    expect(classifyArtifact(zipHeader, Buffer.alloc(0), Buffer.from('AndroidManifest.xml classes.dex'))).toMatchObject({ format: 'apk', managed: true })
    expect(classifyArtifact(zipHeader, Buffer.alloc(0), Buffer.from('AndroidManifest.xml'))).toMatchObject({ format: 'zip', managed: 'unknown' })
    expect(classifyArtifact(Buffer.alloc(0))).toMatchObject({ format: 'unknown', managed: 'unknown' })
  })

  it('indexes a synthetic artifact through the same bounded classifier and content hash', async () => {
    const base = await mkdtemp(join(tmpdir(), 'dsh-reverse-contract-'))
    const path = join(base, 'sample.elf')
    const contents = elfX64()
    created.push(path)
    try {
      await writeFile(path, contents)
      const node = await indexArtifact({ attrs: { path } }, 'root')
      const sha = createHash('sha256').update(contents).digest('hex')
      expect(node.id).toBe(artifactIdFromSha(sha))
      expect(node).toMatchObject({
        kind: 'Artifact',
        key: path,
        label: 'sample.elf',
        status: 'queued',
        attrs: {
          cell: 'root',
          path,
          sha256: sha,
          sizeBytes: contents.length,
          extension: '.elf',
          magic: '7f454c46020101000000000000000000',
          format: 'elf',
          architecture: 'x86-64',
          endianness: 'little',
          managed: false,
          classificationLimitations: [],
        },
      })
    } finally {
      await unlink(path)
      await rmdir(base)
    }
  })
})

describe('frontier artifact subject metadata', () => {
  it('adds format, architecture, managed and recommended skill without changing the action id', () => {
    const pe = artifactNode({ format: 'pe', architecture: 'x86-64', managed: false })
    const dex = artifactNode({ format: 'dex', architecture: 'dalvik', managed: true })
    const peState = { ...emptyReverseState('subject-pe'), goal, nodes: { [pe.id]: pe } }
    const dexState = { ...emptyReverseState('subject-dex'), goal, nodes: { [dex.id]: dex } }
    const peAction = computeFrontier(peState)[0]!
    const dexAction = computeFrontier(dexState)[0]!

    expect(peAction.subject).toEqual({
      kind: 'Artifact', key: 'sample.bin', label: 'sample.bin', format: 'pe', architecture: 'x86-64', managed: false, recommendedSkill: 'native-static',
    })
    expect(dexAction.subject).toMatchObject({ format: 'dex', architecture: 'dalvik', managed: true, recommendedSkill: 'managed-mobile' })
    expect(peAction.actionId).toBe(actionId('ingest', pe.id, { nodeId: pe.id }))
    expect(dexAction.actionId).toBe(peAction.actionId)
  })

  it('omits absent metadata and never recommends a skill for non-artifact nodes', () => {
    const artifact = artifactNode({})
    const hypothesis: ReverseNode = {
      id: 'hypothesis:metadata', kind: 'Hypothesis', key: 'metadata', label: 'metadata', status: 'queued',
      attrs: { cell: 'root', format: 'pe' }, evidenceIds: [], revision: 1,
    }
    const state = { ...emptyReverseState('subject-sparse'), goal, nodes: { [artifact.id]: artifact, [hypothesis.id]: hypothesis } }
    const actions = computeFrontier(state, { excludeClaimed: false })
    const artifactAction = actions.find(action => action.targetId === artifact.id)!
    const hypothesisAction = actions.find(action => action.targetId === hypothesis.id)!
    expect(artifactAction.subject).toEqual({ kind: 'Artifact', key: 'sample.bin', label: 'sample.bin', recommendedSkill: 'reverse-triage' })
    expect(hypothesisAction.subject).toEqual({ kind: 'Hypothesis', key: 'metadata', label: 'metadata', format: 'pe' })
  })
})
