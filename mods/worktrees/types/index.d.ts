export type Status = 'risk' | 'work' | 'live' | 'idle' | 'unknown' | 'conflict'

export type Worktree = {
  path: string
  repo: string
  name: string
  branch: string
  isMain: boolean
  isNew: boolean
  status: Status
  reason: string
  idleDays: number
  dirty: number | null
  unresolved: number | null
  localOnly: number | null
}

export type Repo = { path: string; name: string; worktrees: Worktree[] }

export type Snapshot = { now: number; repos: Repo[]; error: string }

declare module 'claude-code' {
  interface PluginState {
    worktrees: {
      snapshot: Snapshot | null
      isRiskOnly: boolean
      isScanning: boolean
      selected: string | null
    }
  }
}
