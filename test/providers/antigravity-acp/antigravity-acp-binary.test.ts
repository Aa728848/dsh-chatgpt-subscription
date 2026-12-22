/**
 * Binary resolution and download. No test here touches the network: the archive is either already a
 * fixture file or fetched through an injected `fetch`. What is asserted is the order in which
 * candidates are tried, and the two safety properties that make the download acceptable at all - a
 * redirect is refused, and a hash mismatch deletes the bytes instead of executing them - plus the
 * executable bits and companion files on which the extracted server depends.
 */
import { describe, expect, it } from 'vitest'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import {
  ACP_MAX_ARCHIVE_BYTES,
  ACP_BINARY_RELEASES,
  AcpBinaryCache,
  acpLaunchArgs,
  cachedExecutablePath,
  downloadRelease,
  localCliCandidates,
  resolveAcpBinary,
  zipEntryExecutableMode,
} from '../../../src/host/providers/antigravity-acp/binary.ts'

interface ZipFixtureEntry {
  name: string
  content: string
  /** Unix permission bits recorded in the central directory. */
  mode?: number
}

/** Build a ZIP whose central directory records Unix permissions, as the official archive does. */
function zipOfEntries(entries: readonly ZipFixtureEntry[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let localOffset = 0
  let centralSize = 0
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8')
    const raw = Buffer.from(entry.content, 'utf8')
    const compressed = deflateRawSync(raw)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    localParts.push(local, nameBytes, compressed)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    // Version made by Unix (3.x), so the upper half of the external attributes is a mode.
    central.writeUInt16LE(0x0314, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(8, 10)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt32LE(((entry.mode ?? 0o644) & 0o777) << 16, 38)
    central.writeUInt32LE(localOffset, 42)
    centralParts.push(central, nameBytes)
    localOffset += local.length + nameBytes.length + compressed.length
    centralSize += central.length + nameBytes.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(localOffset, 16)
  return Buffer.concat([...localParts, ...centralParts, end])
}

function zipOf(name: string, content: string, mode = 0o644): Buffer {
  return zipOfEntries([{ name, content, mode }])
}

function workspace(): { dir: string; dispose(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'acp-binary-test-'))
  return { dir, dispose: () => rmSync(dir, { recursive: true, force: true }) }
}

describe('candidate discovery', () => {
  it('looks for the local CLI under ~/.gemini/bin, Windows extension first', () => {
    expect(localCliCandidates('C:/Users/a', 'win32')).toEqual([
      join('C:/Users/a', '.gemini', 'bin', 'agy.exe'),
      join('C:/Users/a', '.gemini', 'bin', 'agy.cmd'),
      join('C:/Users/a', '.gemini', 'bin', 'agy'),
    ])
    expect(localCliCandidates('C:/Users/a', 'linux')).toEqual([join('C:/Users/a', '.gemini', 'bin', 'agy')])
  })

  it('prefers a usable local CLI over the download', async () => {
    const space = workspace()
    const binDir = join(space.dir, '.gemini', 'bin')
    mkdirSync(binDir, { recursive: true })
    const local = join(binDir, 'agy')
    writeFileSync(local, 'binary', 'utf8')
    try {
      const resolved = await resolveAcpBinary(null, {
        platform: 'linux-x64',
        home: () => space.dir,
        env: {},
        cacheRoot: () => join(space.dir, 'cache'),
        readVersion: async (command) => (command === local ? '1.5.3' : undefined),
        readAcpHelp: async () => '  --process-per-session  Run isolated sessions',
      })
      expect(resolved.binary).toMatchObject({ path: local, kind: 'local-cli', version: '1.5.3' })
      expect(acpLaunchArgs(resolved.binary!)).toContain('--process-per-session')
    } finally {
      space.dispose()
    }
  })

  it('skips a file that exists but does not answer --version', async () => {
    const space = workspace()
    const broken = join(space.dir, '.gemini', 'bin', 'agy')
    mkdirSync(join(space.dir, '.gemini', 'bin'), { recursive: true })
    writeFileSync(broken, 'not really a binary', 'utf8')
    try {
      const resolved = await resolveAcpBinary(null, {
        platform: 'linux-x64',
        home: () => space.dir,
        env: {},
        cacheRoot: () => join(space.dir, 'cache'),
        readVersion: async () => undefined,
        fetchFn: (async () => new Response('nope', { status: 500 })) as unknown as typeof fetch,
      })
      // A broken shim must not be reported as usable; the resolution reports why
      // nothing was found instead.
      expect(resolved.binary).toBeUndefined()
      expect(resolved.diagnostics.error).toContain('500')
    } finally {
      space.dispose()
    }
  })
})

describe('acpLaunchArgs', () => {
  it('uses no CLI flags for the standalone ACP server on Windows', () => {
    expect(acpLaunchArgs({ path: 'C:/cache/agy_acp_server.exe', kind: 'downloaded' }, 'win32')).toEqual([])
    expect(acpLaunchArgs({ path: '/opt/agy_acp_server.par', kind: 'configured' }, 'win32')).toEqual([])
  })

  it('passes the Registry-required empty uid to standalone Linux servers', () => {
    expect(acpLaunchArgs({ path: '/opt/agy_acp_server.par', kind: 'downloaded' }, 'linux')).toEqual(['--uid='])
    expect(acpLaunchArgs({ path: '/opt/agy_acp_server.par', kind: 'configured' }, 'linux')).toEqual(['--uid='])
  })

  it('preserves the full agy CLI arguments', () => {
    expect(acpLaunchArgs({ path: '/home/a/.gemini/bin/agy', kind: 'local-cli' })).toEqual(['acp', '--disable-telemetry'])
  })
})

describe('downloadRelease', () => {
  const release = {
    version: '9.9.9',
    url: 'https://example.invalid/archive.zip',
    sha256: '',
    executable: 'agy_acp_server.exe',
    companions: ['localharness_external.exe'],
  }

  it('extracts a verified archive into the cache and returns the executable', async () => {
    const space = workspace()
    const archive = zipOfEntries([
      { name: release.executable, content: 'MZ fake binary' },
      { name: release.companions[0] ?? 'localharness_external.exe', content: 'helper' },
    ])
    const withHash = { ...release, sha256: (await import('node:crypto')).createHash('sha256').update(archive).digest('hex') }
    try {
      const path = await downloadRelease(withHash, space.dir, (async () => new Response(archive)) as unknown as typeof fetch)
      expect(path).toBe(cachedExecutablePath(space.dir, withHash))
      expect(readFileSync(path, 'utf8')).toBe('MZ fake binary')
    } finally {
      space.dispose()
    }
  })

  it('deletes the bytes and refuses when the hash does not match', async () => {
    const space = workspace()
    const archive = zipOf(release.executable, 'MZ fake binary')
    try {
      await expect(
        downloadRelease({ ...release, sha256: 'deadbeef' }, space.dir, (async () => new Response(archive)) as unknown as typeof fetch),
      ).rejects.toThrow(/sha256/)
      expect(() => readFileSync(cachedExecutablePath(space.dir, release), 'utf8')).toThrow()
    } finally {
      space.dispose()
    }
  })

  it('refuses a redirect instead of following it', async () => {
    const space = workspace()
    try {
      await expect(
        downloadRelease({ ...release, sha256: 'x' }, space.dir, (async () => new Response('moved', { status: 302, headers: { location: 'https://elsewhere.invalid/x.zip' } })) as unknown as typeof fetch),
      ).rejects.toThrow(/302/)
    } finally {
      space.dispose()
    }
  })

  it('cancels a stream immediately once undeclared bytes cross the budget, without buffering the whole body', async () => {
    const space = workspace()
    let pulls = 0
    let cancelled = false
    const chunk = new Uint8Array(256)
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1
        controller.enqueue(chunk)
      },
      cancel() { cancelled = true },
    })
    try {
      const response = new Response(body, { status: 200 })
      await expect(
        downloadRelease(release, space.dir, (async () => response) as unknown as typeof fetch, { maxBytes: 1_024 }),
      ).rejects.toThrow(/larger/)
      expect(cancelled).toBe(true)
      expect(pulls).toBeLessThan(20)
    } finally {
      space.dispose()
    }
  })

  it('aborts a stalled body stream on the overall timeout and cancels non-ok response bodies', async () => {
    const space = workspace()
    let cancelled = false
    const stalled = new ReadableStream<Uint8Array>({
      pull() { return new Promise<void>(() => {}) },
      cancel() { cancelled = true },
    })
    let httpBodyCancelled = false
    const httpBody = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(4)) },
      cancel() { httpBodyCancelled = true },
    })
    try {
      const started = Date.now()
      await expect(
        downloadRelease(release, space.dir, (async () => new Response(stalled)) as unknown as typeof fetch, { timeoutMs: 30 }),
      ).rejects.toThrow(/timed out/)
      expect(Date.now() - started).toBeLessThan(2_000)
      expect(cancelled).toBe(true)

      await expect(
        downloadRelease(release, space.dir, (async () => new Response(httpBody, { status: 502 })) as unknown as typeof fetch),
      ).rejects.toThrow(/502/)
      expect(httpBodyCancelled).toBe(true)
    } finally {
      space.dispose()
    }
  })

  it('passes the timeout signal to fetch itself so a stalled connection cannot hang forever', async () => {
    const space = workspace()
    let sawSignal: AbortSignal | undefined
    const hangingFetch = ((_url: unknown, init?: { signal?: AbortSignal }) => {
      sawSignal = init?.signal
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
      })
    }) as unknown as typeof fetch
    try {
      await expect(
        downloadRelease(release, space.dir, hangingFetch, { timeoutMs: 30 }),
      ).rejects.toThrow(/timed out/)
      expect(sawSignal?.aborted).toBe(true)
    } finally {
      space.dispose()
    }
  })

  it('refuses an archive whose declared size exceeds the download bound', async () => {
    const space = workspace()
    try {
      const response = new Response('', { headers: { 'content-length': String(ACP_MAX_ARCHIVE_BYTES + 1) } })
      await expect(
        downloadRelease({ ...release, sha256: 'x' }, space.dir, (async () => response) as unknown as typeof fetch),
      ).rejects.toThrow(/larger/)
    } finally {
      space.dispose()
    }
  })
})

describe('archive permissions', () => {
  const release = {
    version: '9.9.9',
    url: 'https://example.invalid/archive.zip',
    sha256: '',
    executable: 'agy_acp_server.par',
    companions: ['localharness_external'],
  }

  it('reads execute bits only from Unix-built ZIP metadata', () => {
    expect(zipEntryExecutableMode(0x0314, 0o100755 << 16)).toBe(0o755)
    expect(zipEntryExecutableMode(0x0314, 0o100575 << 16)).toBe(0o755)
    expect(zipEntryExecutableMode(0x0314, 0o100700 << 16)).toBe(0o744)
    expect(zipEntryExecutableMode(0x0314, 0o100644 << 16)).toBeUndefined()
    expect(zipEntryExecutableMode(0x0014, 0o100755 << 16)).toBeUndefined()
  })

  it('does not reuse a cached executable when its companion is missing', async () => {
    const space = workspace()
    const linux = ACP_BINARY_RELEASES['linux-x64']
    if (linux === undefined) throw new Error('the Linux ACP release must be pinned')
    const cacheRoot = join(space.dir, 'cache')
    const directory = join(cacheRoot, linux.version)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, linux.executable), 'main', 'utf8')
    try {
      const resolved = await resolveAcpBinary(null, {
        platform: 'linux-x64',
        home: () => join(space.dir, 'home'),
        env: {},
        cacheRoot: () => cacheRoot,
        fetchFn: (async () => { throw new Error('redownload attempted') }) as unknown as typeof fetch,
      })
      expect(resolved.binary).toBeUndefined()
      expect(resolved.diagnostics.error).toContain('redownload attempted')
    } finally {
      space.dispose()
    }
  })

  it.skipIf(process.platform === 'win32')('restores execute bits for every executable in the archive', async () => {
    const space = workspace()
    const helper = 'localharness_external'
    const archive = zipOfEntries([
      { name: release.executable, content: 'MZ fake binary', mode: 0o775 },
      { name: helper, content: '#!/bin/sh\n', mode: 0o575 },
    ])
    const withHash = { ...release, sha256: (await import('node:crypto')).createHash('sha256').update(archive).digest('hex') }
    try {
      const executable = await downloadRelease(withHash, space.dir, (async () => new Response(archive)) as unknown as typeof fetch)
      const helperPath = join(dirname(executable), helper)
      expect(readFileSync(helperPath, 'utf8')).toBe('#!/bin/sh\n')
      expect(statSync(executable).mode & 0o111).toBe(0o111)
      expect(statSync(helperPath).mode & 0o111).toBe(0o111)
    } finally {
      space.dispose()
    }
  })

  it.skipIf(process.platform === 'win32')('repairs a cached release installed without execute bits', async () => {
    const space = workspace()
    const linux = ACP_BINARY_RELEASES['linux-x64']
    if (linux === undefined) throw new Error('the Linux ACP release must be pinned')
    const cacheRoot = join(space.dir, 'cache')
    const directory = join(cacheRoot, linux.version)
    mkdirSync(directory, { recursive: true })
    const executable = join(directory, linux.executable)
    const helper = join(directory, linux.companions[0] ?? 'localharness_external')
    writeFileSync(executable, 'main', 'utf8')
    writeFileSync(helper, 'helper', 'utf8')
    chmodSync(executable, 0o644)
    chmodSync(helper, 0o644)
    try {
      const resolved = await resolveAcpBinary(null, {
        platform: 'linux-x64',
        home: () => join(space.dir, 'home'),
        env: {},
        cacheRoot: () => cacheRoot,
        fetchFn: (async () => { throw new Error('a complete cache must not download again') }) as unknown as typeof fetch,
      })
      expect(resolved.binary?.path).toBe(executable)
      expect(statSync(executable).mode & 0o100).toBe(0o100)
      expect(statSync(helper).mode & 0o100).toBe(0o100)
    } finally {
      space.dispose()
    }
  })
})

describe('the pinned registry entry', () => {
  it('publishes an archive for the six platforms the registry lists', () => {
    expect(Object.keys(ACP_BINARY_RELEASES).sort()).toEqual([
      'darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64',
    ])
    for (const release of Object.values(ACP_BINARY_RELEASES)) {
      expect(release.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(release.url.startsWith('https://dl.google.com/')).toBe(true)
    }
  })
})


describe('passive resolution', () => {
  it('reports a missing CLI without downloading one', async () => {
    // The settings card renders through this path. Downloading a release behind a
    // page render is an install nobody asked for.
    const space = workspace()
    try {
      let fetched = 0
      const resolved = await resolveAcpBinary(null, {
        platform: 'linux-x64',
        env: {},
        home: () => join(space.dir, 'home'),
        cacheRoot: () => join(space.dir, 'cache'),
        fetchFn: (async () => {
          fetched += 1
          throw new Error('a passive read must not fetch')
        }) as unknown as typeof fetch,
        download: false,
      })
      expect(resolved.binary).toBeUndefined()
      expect(resolved.diagnostics.deferred).toBe(true)
      expect(resolved.diagnostics.error).toContain('is installed yet')
      expect(fetched).toBe(0)
    } finally {
      space.dispose()
    }
  })
})

describe('AcpBinaryCache', () => {
  it('cannot reinstate an invalidated executable after a delayed probe', async () => {
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    let first = true
    const cache = new AcpBinaryCache(async () => {
      const stale = first
      first = false
      if (stale) await pending
      return { binary: { path: stale ? '/old' : '/new', kind: 'configured' }, diagnostics: { tried: [] } }
    })
    const old = cache.read()
    cache.invalidate()
    expect((await cache.read()).binary?.path).toBe('/new')
    release()
    await old
    expect(cache.peek()?.binary?.path).toBe('/new')
  })

  it('never serves a download-less miss to an active caller', async () => {
    let calls = 0
    const cache = new AcpBinaryCache(async () => {
      calls += 1
      return calls === 1
        ? { diagnostics: { tried: [], error: 'not installed yet' } }
        : { binary: { path: '/opt/agy', kind: 'downloaded' as const }, diagnostics: { tried: [] } }
    })
    const passive = await cache.read({ download: false })
    expect(passive.binary).toBeUndefined()
    expect(calls).toBe(1)
    // The turn asks the same question a moment later: it may still install.
    const active = await cache.read({ download: true })
    expect(active.binary?.path).toBe('/opt/agy')
    expect(calls).toBe(2)
    // And once resolved, the passive poll reuses it instead of re-reading the disk.
    const again = await cache.read({ download: false })
    expect(again.binary?.path).toBe('/opt/agy')
    expect(calls).toBe(2)
    cache.invalidate()
    await cache.read({ download: false })
    expect(calls).toBe(3)
  })

  it('re-resolves when a download-allowed caller arrives during a passive read', async () => {
    type Resolution = Awaited<ReturnType<AcpBinaryCache['read']>>
    let releasePassive: (value: Resolution) => void = () => undefined
    const calls: boolean[] = []
    const cache = new AcpBinaryCache((options) => {
      const download = options.download !== false
      calls.push(download)
      if (!download) {
        return new Promise<Resolution>((resolve) => {
          releasePassive = resolve
        })
      }
      return Promise.resolve<Resolution>({
        binary: { path: '/opt/agy', kind: 'downloaded' as const },
        diagnostics: { tried: [] },
      })
    })
    const passive = cache.read({ download: false })
    const active = cache.read({ download: true })
    releasePassive({ diagnostics: { tried: [], error: 'nothing local', deferred: true } })
    expect((await passive).binary).toBeUndefined()
    // The turn may still install: it must not inherit the page render's answer.
    expect((await active).binary?.path).toBe('/opt/agy')
    expect(calls).toEqual([false, true])
  })
})
