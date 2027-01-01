import type { SwarmState, SwarmTask } from './swarm-types.ts'

export interface HandoffHold { taskId: string; needs: 'artifact' | 'evidence' | 'result' | 'decision' | 'revalidate'; from?: string }

export function directEvidence(task: SwarmTask) {
  return task.evidence?.filter(e => e.kind === 'Observed' || e.kind === 'Measured') ?? []
}

/** Called only once all prerequisite tasks have settled successfully. */
export function handoffHold(task: SwarmTask, byId: ReadonlyMap<string, SwarmTask>): HandoffHold | undefined {
  const taskId = task.id
  for (const from of task.dependsOn) {
    const dep = byId.get(from)!
    if (dep.summaryEmpty || dep.partial) return { taskId, from, needs: 'result' }
    if ((task.dependency === 'artifact' || task.context === 'artifact-only') && !dep.artifacts?.length) return { taskId, from, needs: 'artifact' }
    if (task.context === 'evidence-only' && !directEvidence(dep).length) return { taskId, from, needs: 'evidence' }
    if (task.dependency === 'decision' && !dep.summary?.trim()) return { taskId, from, needs: 'result' }
  }
  if (task.dependency === 'decision' && !task.decision) return { taskId, needs: 'decision' }
  return task.stale ? { taskId, needs: 'revalidate' } : undefined
}

export function handoffs(state: SwarmState): { ready: SwarmTask[]; holds: HandoffHold[] } {
  const ready: SwarmTask[] = []
  const holds: HandoffHold[] = []
  const byId = new Map(state.tasks.map(t => [t.id, t]))
  for (const task of state.tasks) {
    if (task.status !== 'queued' && !task.stale) continue
    if (!task.dependsOn.every(id => {
      const dep = byId.get(id)
      return dep?.status === 'done' && !dep.stale
    })) continue
    const hold = handoffHold(task, byId)
    if (hold) holds.push(hold)
    else ready.push(task)
  }
  return { ready, holds }
}
