/**
 * Prune the team board archive.
 *
 * A board is kept after delivery so a run can be reviewed, which means the
 * archive needs a horizon rather than a delete-on-exit rule: this walks ONE
 * plugin-owned directory under the DSH home, removes boards older than the
 * retention window, and removes a run directory only when that board was its
 * only entry.
 *
 * Never recursive. A junction or symlink under the temp root would make a
 * recursive delete destroy a real tree somewhere else, so a link (or anything
 * that is not a plain directory) is skipped, and nothing but `board.jsonl` is
 * ever unlinked.
 * @module dsh-chatgpt-subscription/team-board-sweep
 */

import { lstatSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { dshHomeDir } from '../../common/home.ts'

/** The one directory this plugin owns under the DSH home, next to `sessions/`. */
export const TEAM_BOARD_ROOT_NAME = 'team'

/** The narrative file a run appends to, and the only name this sweep unlinks. */
export const TEAM_BOARD_FILE = 'board.jsonl'

/** How long a board stays reviewable before the next load prunes it. */
export const TEAM_BOARD_TTL_MS = 30 * 24 * 60 * 60 * 1000

/** What one sweep changed. */
export interface TeamBoardSweep {
  /** Board files unlinked. */
  readonly removedFiles: number
  /** Run directories removed because the board was their only entry. */
  readonly removedDirs: number
  /** Entries left alone: too fresh, a link, not a directory, or an error. */
  readonly kept: number
}

/**
 * The directory the preset writes boards under, and the persona names.
 * @param base - DSH home, injectable for tests.
 * @returns the absolute root of the archive.
 */
export function teamBoardRoot(base: string = dshHomeDir()): string {
  return join(base, TEAM_BOARD_ROOT_NAME)
}

/** Whether one entry can be treated as a run directory this plugin owns. */
function isPlainDirectory(path: string): boolean {
  try {
    const stat = lstatSync(path)
    return stat.isDirectory() && !stat.isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * Remove boards past the retention window.
 *
 * Every failure is local to one entry and reported through `kept`; a read-only
 * temp root or a locked file must never fail plugin load.
 * @param options - root, clock, and the retention window.
 * @returns counts for the caller's log line.
 */
export function sweepTeamBoards(options: {
  root?: string
  now?: number
  ttlMs?: number
} = {}): TeamBoardSweep {
  const root = options.root ?? teamBoardRoot()
  const now = options.now ?? Date.now()
  const ttlMs = options.ttlMs ?? TEAM_BOARD_TTL_MS
  let removedFiles = 0
  let removedDirs = 0
  let kept = 0

  let entries: string[]
  try {
    entries = readdirSync(root)
  } catch {
    // Absent root is the normal case: no run has ever written a board.
    return { removedFiles: 0, removedDirs: 0, kept: 0 }
  }

  for (const name of entries) {
    const dir = join(root, name)
    if (!isPlainDirectory(dir)) { kept++; continue }
    try {
      const stat = lstatSync(dir)
      if (now - stat.mtimeMs < ttlMs) { kept++; continue }
    } catch { kept++; continue }

    const board = join(dir, TEAM_BOARD_FILE)
    try {
      const boardStat = lstatSync(board)
      if (boardStat.isSymbolicLink()) { kept++; continue }
      unlinkSync(board)
      removedFiles++
    } catch { /* no board there: fall through to the empty-directory check */ }

    let remaining: string[] = []
    try {
      remaining = readdirSync(dir)
    } catch { kept++; continue }
    if (remaining.length > 0) { kept++; continue }
    try {
      rmdirSync(dir)
      removedDirs++
    } catch { kept++ }
  }

  return { removedFiles, removedDirs, kept }
}
