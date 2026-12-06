/** Observable surface a composer badge needs from the model-directory store.
 * Only the observable members are declared here, so the badge does not depend on a particular client-runtime package generation.
 */
export interface SnapshotStore<T> {
  /** Read the cached snapshot reference. */
  getSnapshot(): T
  /**
   * Subscribe to snapshot invalidation.
   * @param listener - invalidation callback.
   * @returns unsubscribe function.
   */
  subscribe(listener: () => void): () => void
}
