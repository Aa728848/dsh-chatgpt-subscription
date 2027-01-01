const paths = {
  members: 'M9 6a3 3 0 1 0 6 0 3 3 0 0 0-6 0ZM3 18a3 3 0 1 0 6 0 3 3 0 0 0-6 0Zm12 0a3 3 0 1 0 6 0 3 3 0 0 0-6 0ZM12 9v3m-6 3v-2q0-1 1-1h10q1 0 1 1v2',
  criteria: 'M12 2.5c3 2 5.6 2.9 8 3.5v5.4c0 4.8-3.6 8.2-8 10.1-4.4-1.9-8-5.3-8-10.1V6c2.4-.6 5-1.5 8-3.5ZM8.5 12l2.3 2.3 4.9-5',
  check: 'm5 12 4.5 4.5L19 7',
  chevron: 'm6 9 6 6 6-6',
  dependency: 'M20 5v5a4 4 0 0 1-4 4H4m5-5-5 5 5 5',
  alert: 'M12 5v9m0 4v1',
}

export function SwarmIcon({ name }: { name: keyof typeof paths }) {
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name]} />
    </svg>
  )
}

const hex = 'M0-9 7.8-4.5V4.5L0 9l-7.8-4.5v-9Z'

export function SwarmEmblem() {
  return (
    <svg className="dsh-swarm-emblem" aria-hidden="true" viewBox="0 0 36 36" width="32" height="32" fill="currentColor" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
      <path d={hex} transform="translate(18 10)" />
      <path d={hex} transform="translate(9 25.5)" />
      <path d={hex} transform="translate(27 25.5)" />
    </svg>
  )
}

export function SwarmPattern() {
  return (
    <svg className="dsh-swarm-pattern" aria-hidden="true" width="216" height="108" viewBox="0 0 96 48" fill="none" stroke="currentColor" strokeWidth=".5">
      {[0, 1, 2, 3].map(row => (
        <g key={row} transform={`translate(${row % 2 * 7.8} ${row * 13.5})`}>
          {[0, 1, 2, 3, 4, 5, 6].map(col => (
            <path key={col} d={hex} transform={`translate(${col * 15.6})`} />
          ))}
        </g>
      ))}
    </svg>
  )
}
