/** `remote.workspaceFiles.list` returns direct children relative to the workspace root, the same coordinate system the composer's `@` references use.
 * The service is optional: when absent, media fields fall back to manual path entry.
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { RemoteResult } from './video-slots.ts'
import { listWorkspaceDirectory, type WorkspaceLocation } from './workspace-files-compat.ts'

/** 目录里的一项（`WorkspaceDirectoryEntry` 的窄化副本）。 */
export interface WorkspaceEntry {
  /** 文件名或目录名。 */
  readonly name: string
  /** 相对工作区根的路径；拼在已列出的目录后面。 */
  readonly path: string
  /** 是否目录；目录在补全里带一个尾斜杠，便于继续下钻。 */
  readonly directory: boolean
}

/** 列一个目录的直接子项；路径相对工作区根，空串是工作区根。 */
export type WorkspaceLister = (path: string) => Promise<readonly WorkspaceEntry[]>

/** `remote.workspaceFiles.list` 的最小形状（兼容 ≤0.4.0-alpha.1 字符串路径与 ≥0.4.0-alpha.2 `WorkspaceLocation`）。 */
interface WorkspaceFilesListFace {
  readonly list?: (
    sessionId: string,
    pathOrLocation: string | WorkspaceLocation,
    signal?: AbortSignal,
  ) => Promise<RemoteResult<{ readonly path: string, readonly entries: readonly { name: string, type: string }[] }>>
}

/** 从上下文里取 `remote.workspaceFiles`；取不到就是 undefined。 */
function resolveWorkspaceFiles(ctx: ClientContext): WorkspaceFilesListFace | undefined {
  const get = (ctx as unknown as { get?: (name: string) => unknown }).get?.bind(ctx)
  if (get === undefined) {
    // 测试替身没有 `get`：退回到普通属性读。
    try {
      const remote = (ctx as unknown as { remote?: { workspaceFiles?: WorkspaceFilesListFace } }).remote
      return typeof remote?.workspaceFiles?.list === 'function' ? remote.workspaceFiles : undefined
    } catch {
      return undefined
    }
  }
  try {
    const direct = get('remote.workspaceFiles') as WorkspaceFilesListFace | undefined
    if (typeof direct?.list === 'function') return direct
  } catch {
    // Cordis 拒绝未声明的属性读：继续试下一条路径。
  }
  try {
    const remote = get('remote') as { workspaceFiles?: WorkspaceFilesListFace } | undefined
    return typeof remote?.workspaceFiles?.list === 'function' ? remote.workspaceFiles : undefined
  } catch {
    return undefined
  }
}

/** 为一条会话准备目录列表器。 返回的列表器**不抛异常**：远端失败、服务缺席、目录不存在都收敛成空数组——补全 少几行是可接受的，让一次按键变成一条控制台异常不是。
 */
export function workspaceListerFor(ctx: ClientContext, sessionId: string): WorkspaceLister | undefined {
  const workspaceFiles = resolveWorkspaceFiles(ctx)
  if (typeof workspaceFiles?.list !== 'function') return undefined
  return async (path: string): Promise<readonly WorkspaceEntry[]> => {
    try {
      const result = await listWorkspaceDirectory(ctx, workspaceFiles, sessionId, path)
      if (result.ok !== true) return []
      const base = result.value.path
      return result.value.entries.map(entry => ({
        name: entry.name,
        path: base === '' ? entry.name : base + '/' + entry.name,
        directory: entry.type === 'directory',
      }))
    } catch {
      return []
    }
  }
}

/** 在一条已命中的路径后面拼一个子项，处理根目录那一档。 */
export function joinWorkspacePath(base: string, name: string): string {
  return base === '' ? name : base + '/' + name
}
