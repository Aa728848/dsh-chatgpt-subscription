// @vitest-environment jsdom
/**
 * Tests for the workspace directory lister behind the media blocks' `@` completion. The panel cannot read the
 * filesystem: the only way it can offer real candidates is `remote.workspaceFiles.list`.
 */
import { describe, expect, it, vi } from 'vitest'
import { joinWorkspacePath, workspaceListerFor } from '../../../src/client/providers/minimax-code/video-workspace.ts'

/** A context whose `get` answers the two service names this module probes. */
function contextWith(services: Record<string, unknown>): never {
  return {
    get: (name: string) => services[name],
  } as never
}

describe('workspaceListerFor', () => {
  it('lists a directory through remote.workspaceFiles.list', async () => {
    const list = vi.fn(async (_sessionId: string, path: string) => ({
      ok: true as const,
      value: {
        path,
        entries: [
          { name: 'docs', type: 'directory' },
          { name: 'a.png', type: 'file' },
        ],
        truncated: false,
      },
    }))
    const lister = workspaceListerFor(contextWith({ 'remote.workspaceFiles': { list } }), 's1')
    expect(lister).toBeDefined()
    const entries = await lister!('')
    // Children of the workspace root carry their own name as the path.
    expect(entries).toEqual([
      { name: 'docs', path: 'docs', directory: true },
      { name: 'a.png', path: 'a.png', directory: false },
    ])
    expect(list).toHaveBeenCalledWith('s1', '')

    // A subdirectory prefixes every child with the listed path.
    expect((await lister!('docs'))[0].path).toBe('docs/docs')
  })

  it('answers an empty list instead of throwing when the remote fails', async () => {
    const failing = workspaceListerFor(contextWith({
      'remote.workspaceFiles': { list: async () => ({ ok: false as const, error: { code: 'x' } }) },
    }), 's1')
    expect(await failing!('')).toEqual([])

    const throwing = workspaceListerFor(contextWith({
      'remote.workspaceFiles': {
        list: () => { throw new Error('no host') },
      },
    }), 's1')
    expect(await throwing!('')).toEqual([])
  })

  it('is undefined when the host has no workspace reader', () => {
    expect(workspaceListerFor(contextWith({}), 's1')).toBeUndefined()
    // A context without even `get` (a bare test double) must not throw.
    expect(workspaceListerFor({} as never, 's1')).toBeUndefined()
  })

  it('joins a workspace child path, root included', () => {
    expect(joinWorkspacePath('', 'a.png')).toBe('a.png')
    expect(joinWorkspacePath('docs', 'a.png')).toBe('docs/a.png')
  })

  it('sends absolute WorkspaceLocation when executionWorkingDirectory is available, including Windows drive roots', async () => {
    const list = vi.fn(async (_sessionId: string, location: { path: string; hostId?: string }) => ({
      ok: true as const,
      value: {
        path: location.path.endsWith('/docs') ? 'docs' : '',
        entries: [{ name: 'clip.mp4', type: 'file' }],
        truncated: false,
      },
    }))
    const posixCtx = contextWith({
      'remote.workspaceFiles': { list },
      sessions: {
        binding: () => ({
          session: { executionWorkingDirectory: () => '/ws' },
        }),
      },
    })
    const posixLister = workspaceListerFor(posixCtx, 's1')
    expect(await posixLister!('')).toEqual([{ name: 'clip.mp4', path: 'clip.mp4', directory: false }])
    expect(await posixLister!('docs')).toEqual([{ name: 'clip.mp4', path: 'docs/clip.mp4', directory: false }])
    expect(list).toHaveBeenNthCalledWith(1, 's1', { path: '/ws' })
    expect(list).toHaveBeenNthCalledWith(2, 's1', { path: '/ws/docs' })

    const winList = vi.fn(async (_sessionId: string, location: { path: string }) => ({
      ok: true as const,
      value: { path: location.path.endsWith('/docs') ? 'docs' : '', entries: [{ name: 'clip.mp4', type: 'file' }], truncated: false },
    }))
    const winCtx = contextWith({
      'remote.workspaceFiles': { list: winList },
      sessions: {
        binding: () => ({
          session: { executionWorkingDirectory: () => 'C:\\ws' },
        }),
      },
    })
    const winLister = workspaceListerFor(winCtx, 's-win')
    expect(await winLister!('')).toEqual([{ name: 'clip.mp4', path: 'clip.mp4', directory: false }])
    expect(await winLister!('docs')).toEqual([{ name: 'clip.mp4', path: 'docs/clip.mp4', directory: false }])
    expect(winList).toHaveBeenNthCalledWith(1, 's-win', { path: 'C:/ws' })
    expect(winList).toHaveBeenNthCalledWith(2, 's-win', { path: 'C:/ws/docs' })
  })

  it('includes hostId when workingDirectoryHost projection is active', async () => {
    const list = vi.fn(async () => ({
      ok: true as const,
      value: { path: '', entries: [{ name: 'remote.mp4', type: 'file' }], truncated: false },
    }))
    const ctx = contextWith({
      'remote.workspaceFiles': { list },
      sessions: {
        binding: () => ({
          session: {
            projections: {
              faceOf: (name: string) => name === 'workingDirectoryHost'
                ? { getSnapshot: () => ({ id: 'ssh-1', cwd: '/remote/app' }) }
                : undefined,
            },
          },
        }),
      },
    })
    const lister = workspaceListerFor(ctx, 's-remote')
    expect(await lister!('out')).toEqual([{ name: 'remote.mp4', path: 'remote.mp4', directory: false }])
    expect(list).toHaveBeenCalledWith('s-remote', { path: '/remote/app/out', hostId: 'ssh-1' })
  })

  it('falls back to WorkspaceLocation on gateway/bad-request and caches the detected protocol mode', async () => {
    const list = vi.fn(async (_sessionId: string, arg: unknown) => {
      if (typeof arg === 'string') {
        return { ok: false as const, error: { code: 'gateway/bad-request', message: 'expected location object' } }
      }
      return { ok: true as const, value: { path: '', entries: [{ name: 'a.mp4', type: 'file' }], truncated: false } }
    })
    const ctx = contextWith({
      'remote.workspaceFiles': { list },
      sessions: {
        list: { getSnapshot: () => [{ id: 's1', workingDirectory: '/fallback/ws' }] },
      },
    })
    const lister = workspaceListerFor(ctx, 's1')
    expect(await lister!('')).toEqual([{ name: 'a.mp4', path: 'a.mp4', directory: false }])
    expect(list).toHaveBeenNthCalledWith(1, 's1', '')
    expect(list).toHaveBeenNthCalledWith(2, 's1', { path: '/fallback/ws' })

    // Subsequent calls go straight to the cached location shape.
    expect(await lister!('clips')).toEqual([{ name: 'a.mp4', path: 'a.mp4', directory: false }])
    expect(list).toHaveBeenNthCalledWith(3, 's1', { path: '/fallback/ws/clips' })
    expect(list).toHaveBeenCalledTimes(3)
  })

  it('does not retry on domain errors like workspace-file/not-found', async () => {
    const list = vi.fn(async () => ({
      ok: false as const,
      error: { code: 'workspace-file/not-found', message: 'missing' },
    }))
    const ctx = contextWith({
      'remote.workspaceFiles': { list },
      sessions: {
        list: { getSnapshot: () => [{ id: 's1', workingDirectory: '/ws' }] },
      },
    })
    const lister = workspaceListerFor(ctx, 's1')
    expect(await lister!('missing')).toEqual([])
    expect(list).toHaveBeenCalledTimes(1)
  })
})
