/** 宿主命令契约的类型入口。 这些形状在早期宿主中住在 `@deepseek-ai/dsh-client-ui-commands` 里，DSH 0.4.0-alpha.2 起服务定义拆至
 * `@deepseek-ai/dsh-client-commands`（`ui-commands` 继续再导出类型，且 `ctx.commandUi.popupFor(scope)` 仅对外声明 `dismiss()`）。
 * 运行时服务由宿主 web app 装配好，通过 `ctx.commandUi` 交过来。所以这里一律 `import type`，`export type` 转发——**任何一处写成值导入，
 * 宿主的运行时就会被打进本插件自己的 `lib/client.js`**，两个副本注册同一个服务名是比编译错误难查得多的问题。
 */

import type { ComponentType } from 'react'
import type { CommandContribution as HarnessCommandContribution } from '@deepseek-ai/dsh-client-ui-commands/client'
import type { CommandIconProps } from './video-command-icon.tsx'

export type {
  ActionSpec,
  CommandUiContract,
  CommandUiSpec,
  PopupSelectSpec,
  SelectOption,
} from '@deepseek-ai/dsh-client-ui-commands/client'

export interface SelectOptionGroup {
  readonly name: string
  readonly label: string
}

export type CommandContribution = HarnessCommandContribution & {
  readonly label?: () => string
  readonly icon?: ComponentType<CommandIconProps>
}

/** 命令回调拿到的会话投影。 它来自 `@deepseek-ai/dsh-client-ui-input-trigger/client` 的
 * `ClientSessionContext`，那个包同样只提供类型、同样不是本插件的直接依赖；而这个 形状只有一个字段，抄一行比再挂一个 peer 便宜。
 */
export interface CommandSessionContext {
  /** 会话身份。宿主不交出 provider、也不交出 RPC —— 见 video-command.ts 顶部。 */
  readonly sessionId: string
}
