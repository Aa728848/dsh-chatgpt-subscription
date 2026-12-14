import { existsSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ReverseError, type ReverseRouteContract, type ReverseScope } from './types.ts'
import { requiredRoutePermissions } from './route-policy.ts'
import type { ReverseEvidenceEffect, ReversePermission } from './tool-contract.ts'

function resolveReal(target: string): string {
  const lexical = resolve(target)
  const suffix: string[] = []
  let current = lexical
  for (;;) {
    if (existsSync(current)) {
      try {
        const real = realpathSync(current)
        return suffix.length === 0 ? real : join(real, ...suffix.reverse())
      } catch {
        return lexical
      }
    }
    const parent = dirname(current)
    if (parent === current) return lexical
    suffix.push(current.slice(parent.length).replace(/^[\\/]+/, ''))
    current = parent
  }
}

function comparePath(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

function withinPath(root: string, candidate: string): boolean {
  const rel = relative(comparePath(root), comparePath(candidate))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * Enforce lexical and real-path containment against `reverse_board` metadata paths.
 * Existing ancestors are resolved with `realpathSync` so symlinks/junctions inside
 * an allowed root cannot escape to denied or external directories.
 */
export function assertPathScope(scope: ReverseScope | undefined, candidate: string): void {
  if (scope === undefined) throw new ReverseError('SCOPE_NOT_INITIALIZED', 'initialize Goal and scope before touching artifacts')
  const target = resolve(candidate)
  const realTarget = resolveReal(target)
  if (scope.deny.some(root => withinPath(resolve(root), target) || withinPath(resolveReal(root), realTarget))) {
    throw new ReverseError('SCOPE_PATH_DENIED', `path is denied: ${target}`)
  }
  const allowed = scope.roots.some(root => withinPath(resolve(root), target) && withinPath(resolveReal(root), realTarget))
  if (scope.roots.length === 0 || !allowed) {
    throw new ReverseError('SCOPE_PATH_DENIED', `path is outside the authorized roots: ${target}; only Steward can add a root through init, so delegated planes must ask Steward or write under an existing root`)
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

export function assertReversePermission(scope: ReverseScope | undefined, permission: ReversePermission): void {
  if (!(scope?.permissions ?? []).includes(permission)) {
    throw new ReverseError('SCOPE_PERMISSION_DENIED', `permission ${permission} is not granted; Steward must declare it explicitly in scope.permissions`)
  }
}

export function assertRouteAuthorization(scope: ReverseScope | undefined, route: ReverseRouteContract): void {
  for (const permission of requiredRoutePermissions(route)) assertReversePermission(scope, permission)
  for (const resource of route.resources ?? []) assertResourceScope(scope, resource)
}

export function assertEvidenceAuthorization(scope: ReverseScope | undefined, effect: ReverseEvidenceEffect | undefined): void {
  const permission: ReversePermission | undefined = effect === 'execute' ? 'target-execute'
    : effect === 'debug-write' ? 'debugger-write'
      : effect === 'annotate' ? 'analysis-database-write'
        : effect === 'patch' ? 'target-patch'
          : effect === 'external' ? 'network-egress'
            : undefined
  if (permission !== undefined) assertReversePermission(scope, permission)
}

export function assertSameCell(expected: string, actual: string): void {
  if (expected !== actual) {
    throw new ReverseError('CELL_MISMATCH', `action belongs to cell ${expected}, not ${actual}`)
  }
}
