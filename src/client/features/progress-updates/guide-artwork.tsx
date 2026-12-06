/** Guide artwork for Progress Updates: fixed brand palette like the platform's own icons, not currentColor. `useId` prefixes the gradient so multiple instances resolve their own `url(#…)`. */

import { useId } from 'react'

export interface GuideArtworkProps {
  size?: number
  className?: string
}

export function ProgressUpdatesArtwork({ size = 36, className }: GuideArtworkProps): React.JSX.Element {
  const uid = `dsh_progress_art_${useId().replaceAll(':', '')}`
  return (
    <svg
      width={size}
      height={size}
      className={className}
      viewBox="0 0 36 36"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      {/* tinted base tile */}
      <rect x="3" y="3" width="30" height="30" rx="9" fill={`url(#${uid}bg)`} fillOpacity="0.18" />
      {/* rising polyline */}
      <path
        d="M9.5 24.2L15 18.6L19.2 22.2L26.5 13.4"
        stroke={`url(#${uid}line)`}
        strokeWidth="2.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* end arrow */}
      <path d="M21.6 12.8H27.2V18.4" stroke="#7C6AEF" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" />
      <defs>
        <linearGradient id={`${uid}bg`} x1="3" y1="3" x2="33" y2="33" gradientUnits="userSpaceOnUse">
          <stop stopColor="#658EFF" />
          <stop offset="1" stopColor="#A797FC" />
        </linearGradient>
        <linearGradient id={`${uid}line`} x1="9.5" y1="24.2" x2="26.5" y2="13.4" gradientUnits="userSpaceOnUse">
          <stop stopColor="#4561EE" />
          <stop offset="1" stopColor="#7C6AEF" />
        </linearGradient>
      </defs>
    </svg>
  )
}
