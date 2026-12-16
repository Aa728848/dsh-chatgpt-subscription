/** Optional right-sidebar slot types are declared locally because ui-sidebar-right is not a dependency; only installed deployments have it. `ProgressUpdate` mirrors the host shape and is pinned by a two-way assignment assertion. */

export interface ProgressUpdate {
  id: string
  /** Source category; `advisor` renders with a localized fixed title. */
  kind?: 'advisor'
  /** Single-line plain-text title, about 60 characters. */
  title?: string
  /** Detail body, about 1000 characters of light Markdown. */
  message: string
  at: number
  source?: string
}

export interface ProgressTask {
  id: string
  content: string
  status: 'pending' | 'in_progress' | 'completed'
  activeForm?: string
}

/** Host-derived turn activity; fields stay optional for older hosts that only send updates. */
export interface ProgressActivity {
  lastReportAt?: number
  latestTurnStartedAt?: number
  latestTurnHasReport?: boolean
  lastCompletedTurnAt?: number
}

/** Right-sidebar tab type registration; fields match `SidebarRightTabDefinition`, this plugin uses id/kind/title. */
export interface SidebarRightTabDefinition {
  readonly id: string
  readonly kind: string
  /** Omitted `patterns` means a page tab opened by kind. */
  readonly patterns?: readonly string[]
  readonly priority?: 'extension' | 'builtin' | 'fallback'
  readonly title: (address: string) => string
  /** The guide entry is the visible arrival point; registering a type alone adds no clickable card. */
  readonly guide?: readonly SidebarRightGuideEntry[]
}

/** One guide entry tile; only title, one-line description and icon are used. */
export interface SidebarRightGuideEntry {
  readonly id: string
  readonly order: number
  /** Lazy title: a locale switch needs no re-registration. */
  readonly title: () => string
  readonly description?: () => string
  readonly icon?: import('react').ComponentType<{ size?: number, className?: string }>
}

export interface SidebarRightTabRegistryService {
  register(definition: SidebarRightTabDefinition): () => void
  get?(kind: string): unknown
}

export interface SidebarRightService {
  openTabIn?(sessionId: string, kind: string): void
  openTab(kind: string): void
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'sidebar.right.pane.tab': { kind: 'keyed'; scope: 'session' }
    'sidebar.right.pane.tab.title': { kind: 'keyed'; scope: 'session' }
  }
}
/* Do not declare the optional `sidebarRight*` services on Cordis: any Context augmentation in src/client/** disables the official `effect` member. They are read through serviceOf() instead. */
