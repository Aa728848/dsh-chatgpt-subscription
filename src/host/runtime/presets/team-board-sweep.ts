/**
 * Prune the team board archive. Boards stay after delivery for review, so the archive
 * needs a retention horizon instead of delete-on-exit; only plugin-owned runs are swept.
 */

import { lstatSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { dshHomeDir } from '../../common/home.ts'

/** The one directory this plugin owns under the DSH home, next to `sessions/`. */
export const TEAM_BOARD_ROOT_NAME = 'team'

/** The narrative file a run appends to, and the only name this sweep unlinks. */
export const TEAM_BOARD_FILE = 'board.jsonl'

export const TEAM_BOARD_TTL_MS = 30 * 24 * 60 * 60 * 1000

export interface TeamBoardSweep {
  /** Board files unlinked. */
  readonly removedFiles: number
  /** Run directories removed because the board was their only entry. */
  readonly removedDirs: number
  /** Entries left alone: too fresh, a link, not a directory, or an error. */
  readonly kept: number
}

/** The archive root and persona names, with DSH home injectable for tests. */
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
 * Remove boards past the retention window. Every failure stays local to one entry; a
 * read-only root or locked file must never fail plugin load.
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
    // Absent root is normal: no run has ever written a board.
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
    } catch { /* No board there: fall through to the empty-directory check. */ }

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
