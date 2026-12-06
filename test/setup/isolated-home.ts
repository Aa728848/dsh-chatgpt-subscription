import { lstatSync, mkdtempSync, readdirSync, rmSync, rmdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeEach } from 'vitest'

// Storage paths that fall back to `$DSH_HOME` must never resolve to the
// developer's real profile; every test file gets a private home instead.
const home = mkdtempSync(path.join(os.tmpdir(), 'dsh-test-home-'))
process.env.DSH_HOME = home

// Re-asserted per test: a fixture may clear the variable for its own setup, but
// must not leave the rest of the run pointing at the real profile.
beforeEach(() => {
  process.env.DSH_HOME = home
})

// The WorkBuddy route reads CodeBuddy's own auth directory rather than `$DSH_HOME`,
// so point it at a private empty directory too; tests needing credentials pass
// their own directory explicitly.
const codeBuddyAuth = mkdtempSync(path.join(os.tmpdir(), 'dsh-test-codebuddy-auth-'))
process.env.CODEBUDDY_AUTH_DIR = codeBuddyAuth

afterAll(() => {
  removeTree(home)
  removeTree(codeBuddyAuth)
})

/**
 * Remove a temp tree, tolerating a peer still writing into it. Shared directories
 * are cleaned up per file, so a flush can race the remove; cleanup is courtesy,
 * not an assertion, and an unremovable tree is left to the OS temp sweeper.
 */
function removeTree(directory: string): void {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      removeTreeOnce(directory)
      return
    } catch {
      // Busy on a shared temp dir: fall through and try again.
    }
  }
  console.warn(`[test-setup] could not remove temp dir ${directory}; leaving it to the OS`)
}

/** Remove files one by one and refuse links instead of following them. */
function removeTreeOnce(directory: string): void {
  const stat = lstatSync(directory)
  if (stat.isSymbolicLink()) throw new Error(`refusing to remove symbolic link ${directory}`)
  if (stat.isFile()) { rmSync(directory); return }
  if (!stat.isDirectory()) throw new Error(`refusing to remove unknown entry ${directory}`)
  for (const entry of readdirSync(directory)) {
    const entryPath = path.join(directory, entry)
    const child = lstatSync(entryPath)
    if (child.isSymbolicLink()) throw new Error(`refusing to remove tree containing symbolic link ${entryPath}`)
    if (child.isDirectory()) removeTreeOnce(entryPath)
    else if (child.isFile()) rmSync(entryPath)
    else throw new Error(`refusing to remove unknown entry ${entryPath}`)
  }
  rmdirSync(directory)
}
