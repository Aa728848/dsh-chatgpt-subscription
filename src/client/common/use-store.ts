/** Subscribe to a snapshot store as a React value. */
import { useSyncExternalStore } from 'react'
import type { SnapshotStore } from '../providers/codex-chatgpt/store.ts'

export function useStore<T>(store: SnapshotStore<T>): T {
  return useSyncExternalStore(
    (listener) => store.subscribe(listener),
    () => store.getSnapshot(),
    () => store.getSnapshot(),
  )
}
