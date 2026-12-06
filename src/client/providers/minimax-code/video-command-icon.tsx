/** The host menu renders icons through a minimal `{ size, className }` shape, so this local outline component avoids depending on a host package that is not installed.
 * A frame around a play triangle distinguishes video generation from playback.
 */

import type { ComponentType } from 'react'

/** 宿主图标的 props 形状（`@deepseek-ai/dsh-client-ui-primitives` 的 `IconProps`）。 */
export interface CommandIconProps {
  /** 边长像素；缺省用字形自己的绘制尺寸。 */
  readonly size?: number | undefined
  /** 布局用的额外 class；颜色一律走 `currentColor`。 */
  readonly className?: string | undefined
}

/** `/video` 的菜单字形：画框里一枚播放三角。
 */
export const VideoCommandIcon: ComponentType<CommandIconProps> = ({ size = 16, className }) => (
  <svg
    width={size}
    height={size}
    className={className}
    viewBox="0 0 16 16"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-hidden="true"
    strokeWidth={1}
  >
    <rect x="1.5" y="3.5" width="13" height="9" rx="2" stroke="currentColor" />
    <path d="M6.6 6.1 10.2 8 6.6 9.9V6.1Z" stroke="currentColor" strokeLinejoin="round" />
  </svg>
)
