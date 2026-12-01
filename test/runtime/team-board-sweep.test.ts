import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TEAM_BOARD_FILE, sweepTeamBoards, teamBoardRoot } from '../../src/host/runtime/presets/team-board-sweep.ts'

const DAY = 24 * 60 * 60 * 1000
const dirs: string[] = []

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'team-sweep-'))
  dirs.push(dir)
  return dir
}

/** One run directory under the plugin's namespace, optionally aged. */
function runDir(base: string, name: string, ageMs: number, files: Record<string, string> = {}): string {
  const dir = join(teamBoardRoot(base), name)
  mkdirSync(dir, { recursive: true })
  for (const [file, body] of Object.entries(files)) writeFileSync(join(dir, file), body)
  const then = new Date(Date.now() - ageMs)
  utimesSync(dir, then, then)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('the team board sweep', () => {
  it('prunes a board past the retention window and the directory it empties', () => {
    const base = scratch()
    const dir = runDir(base, 'run-old', 40 * DAY, { [TEAM_BOARD_FILE]: '{"seq":1}\n' })
    expect(sweepTeamBoards({ root: teamBoardRoot(base) })).toEqual({ removedFiles: 1, removedDirs: 1, kept: 0 })
    expect(readdirSync(teamBoardRoot(base))).toEqual([])
    expect(dir.length).toBeGreaterThan(0)
  })

  it('keeps a recent board: it may still be under review', () => {
    const base = scratch()
    runDir(base, 'run-live', 60_000, { [TEAM_BOARD_FILE]: '{"seq":1}\n' })
    expect(sweepTeamBoards({ root: teamBoardRoot(base) })).toEqual({ removedFiles: 0, removedDirs: 0, kept: 1 })
    expect(readdirSync(join(teamBoardRoot(base), 'run-live'))).toEqual([TEAM_BOARD_FILE])
  })

  it('never deletes anything but the board file, and keeps a directory that holds more', () => {
    const base = scratch()
    const dir = runDir(base, 'run-extra', 40 * DAY, { [TEAM_BOARD_FILE]: 'x', 'notes.md': 'keep me' })
    expect(sweepTeamBoards({ root: teamBoardRoot(base) })).toEqual({ removedFiles: 1, removedDirs: 0, kept: 1 })
    expect(readdirSync(dir)).toEqual(['notes.md'])
  })

  it('skips a link instead of following it', () => {
    const base = scratch()
    const precious = scratch()
    writeFileSync(join(precious, 'notes.md'), 'not yours')
    const root = teamBoardRoot(base)
    mkdirSync(root, { recursive: true })
    const link = join(root, 'run-link')
    let linked = true
    try {
      symlinkSync(precious, link, 'junction')
    } catch {
      linked = false
    }
    if (!linked) {
      // A host that forbids junctions leaves nothing to assert here.
      expect(sweepTeamBoards({ root }).removedFiles).toBe(0)
      return
    }
    const then = new Date(Date.now() - 40 * DAY)
    utimesSync(link, then, then)
    expect(sweepTeamBoards({ root })).toEqual({ removedFiles: 0, removedDirs: 0, kept: 1 })
    expect(readdirSync(precious)).toEqual(['notes.md'])
  })

  it('answers with zeros when no board was ever written', () => {
    expect(sweepTeamBoards({ root: join(scratch(), 'team') })).toEqual({ removedFiles: 0, removedDirs: 0, kept: 0 })
  })
})
