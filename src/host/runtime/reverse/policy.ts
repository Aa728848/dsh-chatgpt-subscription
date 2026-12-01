/** Fail-closed scope checks for reverse actions. @module */
import { isAbsolute, relative, resolve } from 'node:path'
import { ReverseError, type ReverseScope } from './types.ts'

function contained(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

export function assertPathScope(scope: ReverseScope | undefined, candidate: string): void {
  if (scope === undefined) throw new ReverseError('SCOPE_NOT_INITIALIZED', 'initialize Goal and scope before touching artifacts')
  const target = resolve(candidate)
  if (scope.deny.some(root => contained(root, target))) {
    throw new ReverseError('SCOPE_PATH_DENIED', `path is denied: ${target}`)
  }
  if (scope.roots.length === 0 || !scope.roots.some(root => contained(root, target))) {
    throw new ReverseError('SCOPE_PATH_DENIED', `path is outside the authorized roots: ${target}; add its root through init`)
  }
}

function resourceMatches(rule: string, resource: string): boolean {
  return rule.endsWith('*') ? resource.startsWith(rule.slice(0, -1)) : resource === rule
}

export function assertResourceScope(scope: ReverseScope | undefined, resource: string): void {
  if (scope === undefined) throw new ReverseError('SCOPE_NOT_INITIALIZED', 'initialize Goal and scope before leasing resources')
  if (resource.trim().length === 0) throw new ReverseError('INVALID_INPUT', 'resource must not be empty')
  if (!scope.resources.some(rule => resourceMatches(rule, resource))) {
    throw new ReverseError('SCOPE_RESOURCE_DENIED', `resource is outside scope: ${resource}; add an exact key or prefix* through init`)
  }
}

export function assertSameCell(expected: string, actual: string): void {
  if (expected !== actual) {
    throw new ReverseError('CELL_MISMATCH', `action belongs to cell ${expected}, not ${actual}`)
  }
}
