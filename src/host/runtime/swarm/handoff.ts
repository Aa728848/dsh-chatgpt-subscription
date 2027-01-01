import type { SwarmEvidence, SwarmState, SwarmTask } from '../../../shared/swarm-types.ts'
import type { SwarmStrategy } from '../../../shared/orchestration.ts'

export const EVIDENCE_GUIDE = 'For key claims put one source per line: [Observed] file:line, [Measured] command + result, [Derived] inference, [Inherited] source task + reference, [Unverified] assumption. Never promote a peer report to a measurement. Put each artifact locator on its own line: Artifact: path[:line].'

/** Only explicit, bounded records may cross a filtered handoff. The lead still checks their truth. */
export function readWorkerEvidence(task: SwarmTask): void {
  const artifacts: string[] = []
  const evidence: SwarmEvidence[] = []
  for (const raw of (task.summary ?? '').slice(0, 12000).split('\n')) {
    const line = raw.trim()
    const artifact = /^Artifact:\s*(.{1,512})$/i.exec(line)?.[1]?.trim()
    if (artifact && artifacts.length < 12 && !artifacts.includes(artifact)) artifacts.push(artifact)
    const match = /^\[(Observed|Measured|Derived|Inherited|Unverified)\]\s+(.+)/.exec(line)
    if (match && evidence.length < 12) evidence.push({ kind: match[1] as SwarmEvidence['kind'], text: match[2]!.slice(0, 512) })
  }
  if (artifacts.length) task.artifacts = artifacts
  if (evidence.length) task.evidence = evidence
}

/** Apply only the chosen strategy. Plain dependency graphs keep their original semantics. */
export function shapeStrategy(tasks: SwarmTask[], strategy: SwarmStrategy, limit: number): string | undefined {
  const scouts = tasks.filter(t => t.role === 'scout' && !t.dependsOn.length)
  const builders = tasks.filter(t => t.role === 'builder' || t.role === 'uiux')
  if (strategy === 'tournament') {
    if (scouts.length < 2 || scouts.length > limit) return `tournament needs 2–${limit} independent scout proposals; use parallel for ordinary work`
    for (const scout of scouts) scout.context = 'independent'
    // No proposal may start a write before the lead compares all alternatives.
    for (const builder of builders) {
      if (builder.dependsOn.some(id => builders.some(b => b.id === id))) continue
      builder.dependsOn = [...new Set([...builder.dependsOn, ...scouts.map(s => s.id)])]
      builder.dependency = 'decision'
    }
  } else if (strategy === 'explore') {
    for (const scout of scouts) scout.context = 'independent'
  } else if (strategy === 'adversarial') {
    if (!tasks.some(task => task.role === 'critic')) return 'adversarial plans need a read-only critic with a specific counterexample to investigate'
    for (const task of tasks) {
      if (task.role !== 'critic') continue
      if (!task.dependsOn.length) task.dependsOn = builders.map(b => b.id)
      task.context = task.dependsOn.length ? 'artifact-only' : 'independent'
    }
  }
  for (const task of tasks) {
    if (task.dependency && task.dependency !== 'completion' && task.dependsOn.length === 0) return `${task.id}: ${task.dependency} needs dependsOn`
  }
  return undefined
}

export function currentInputs(task: SwarmTask, state: SwarmState): Record<string, number> {
  return Object.fromEntries(task.dependsOn.map(id => [id, state.tasks.find(dep => dep.id === id)!.attempts]))
}

/** Re-execution may change files even if the summary text stays identical. Keep completed
 * descendants for explicit revalidation, but never silently consume or accept them. */
export function invalidateDescendants(tasks: SwarmTask[], targets: ReadonlySet<string>): void {
  const affected = new Set(targets)
  for (const id of affected) {
    for (const task of tasks) {
      if (affected.has(task.id) || !task.dependsOn.includes(id)) continue
      affected.add(task.id)
      delete task.decision
      delete task.revalidation
      if (task.status === 'done') task.stale = true
    }
  }
}
