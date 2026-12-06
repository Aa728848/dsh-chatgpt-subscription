import os from 'node:os'
import path from 'node:path'

/**
 * Harness home shared by every provider store; `DSH_HOME` redirects all at once.
 */
export function dshHomeDir(): string {
  return process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')
}
