import type { Repo, Status, Worktree } from '../types'

const DAY = 86_400
const NEW_FOR = DAY
export const RISK_DAYS = 7

// N time, R repository, P worktree porcelain, B branch timestamp, A activity,
// S path, dirty count, latest sampled mtime, commits absent from remote refs, conflicts.
// Git >= 2.31 for --path-format. Never refresh the index or fetch missing objects.
export const SCAN = String.raw`
export GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL= LC_ALL=C
git() { command git -c core.fsmonitor=false -c core.untrackedCache=false -c maintenance.auto=false "$@"; }
if stat -c %Y / >/dev/null 2>&1; then
  mtime() { stat -c %Y "$1" 2>/dev/null; }
else
  mtime() { stat -f %m "$1" 2>/dev/null; }
fi
printf 'N\t%s\n' "$(date +%s)"
for r in "$@"; do
  case "$r" in "~") r="$HOME" ;; "~/"*) r="$HOME/$(printf %s "$r" | cut -c3-)" ;; esac
  [ -d "$r" ] || { printf 'Unavailable root: %s\n' "$r" >&2; continue; }
  { printf '%s\n' "$r"; find "$r" -maxdepth 5 \( -name node_modules -o -name .superpowers \) -prune -o -type d -name .git -print -prune | sed 's#/\.git$##'; } |
    while IFS= read -r c; do
      git -C "$c" rev-parse --path-format=absolute --git-common-dir 2>/dev/null ||
        { [ ! -e "$c/.git" ] || printf 'Could not read repository: %s\n' "$c" >&2; }
    done
done | sort -u | while IFS= read -r common; do
  case "$common" in */.git) ;; *) continue ;; esac
  repo=$(dirname "$common")
  printf 'R\t%s\n' "$repo"
  list=$(git -C "$repo" worktree list --porcelain) || continue
  printf '%s\n' "$list" | while IFS= read -r p; do printf 'P\t%s\n' "$p"; done
  git -C "$repo" for-each-ref --format='B%09%(refname:strip=2)%09%(committerdate:unix)' refs/heads
  rem=$(git -C "$repo" for-each-ref --count=1 --format='%(refname)' refs/remotes)
  [ -f "$common/logs/HEAD" ] && printf 'A\t%s\t%s\n' "$repo" "$(mtime "$common/logs/HEAD")"
  for d in "$common"/worktrees/*; do
    [ -f "$d/gitdir" ] || continue
    f="$d/logs/HEAD"; [ -f "$f" ] || f="$d/HEAD"
    printf 'A\t%s\t%s\n' "$(sed 's#/\.git$##' "$d/gitdir")" "$(mtime "$f")"
  done
  printf '%s\n' "$list" | sed -n 's/^worktree //p' | while IFS= read -r w; do
    [ -d "$w" ] && [ -e "$w/.git" ] || continue
    [ "$(git -C "$w" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" = "$common" ] || continue
    # A permission warning can mean an incomplete inventory even with exit code 0.
    s=$(git -C "$w" status --porcelain=v1 -uall 2>&1) || continue
    if printf '%s\n' "$s" | grep -Eq '^(warning|error|fatal):'; then continue; fi
    n=0; m=0; u=0
    if [ -n "$s" ]; then
      n=$(printf '%s\n' "$s" | wc -l | tr -d ' ')
      u=$(printf '%s\n' "$s" | grep -Ec '^(DD|AU|UD|UA|DU|AA|UU) ')
      m=$(printf '%s\n' "$s" | head -200 | cut -c4- | sed 's/.* -> //' | while IFS= read -r f; do mtime "$w/$f"; done | sort -n | tail -1)
      [ -n "$m" ] || m=0
    fi
    l=?
    if [ -n "$rem" ]; then
      l=$(git -C "$w" rev-list --count HEAD --not --remotes 2>/dev/null) || l=?
    fi
    printf 'S\t%s\t%s\t%s\t%s\t%s\n' "$w" "$n" "$m" "$l" "$u"
  done
done
`

type RawWorktree = { path: string; branch: string; isPrunable: boolean; isMain: boolean }
type RawRepo = {
  path: string
  worktrees: RawWorktree[]
  commits: Record<string, number>
  active: Record<string, number>
  state: Record<string, { dirty: number; dirtyAt: number; localOnly: number | null; unresolved: number }>
}

export const basename = (path: string): string => path.replace(/\/+$/, '').split('/').pop() || path

export const parse = (text: string): { now: number; repos: RawRepo[] } => {
  let now = 0
  const repos: RawRepo[] = []
  let repo: RawRepo | undefined
  let open: RawWorktree | undefined

  for (const line of text.split('\n')) {
    const [tag, a = '', b = '', c = '', d = '', e = ''] = line.split('\t')
    if (tag === 'N') now = Number(a)
    else if (tag === 'R') {
      repo = { path: a, worktrees: [], commits: {}, active: {}, state: {} }
      open = undefined
      repos.push(repo)
    } else if (!repo) continue
    else if (tag === 'P') {
      const [key = '', ...rest] = a.split(' ')
      const value = rest.join(' ')
      if (key === 'worktree') {
        open = { path: value, branch: '', isPrunable: false, isMain: repo.worktrees.length === 0 }
        repo.worktrees.push(open)
      } else if (open && key === 'branch') open.branch = value.replace(/^refs\/heads\//, '')
      else if (open && key === 'prunable') open.isPrunable = true
    } else if (tag === 'B') repo.commits[a] = Number(b)
    else if (tag === 'A') repo.active[a] = Number(b)
    else if (tag === 'S' && /^\d+$/.test(b) && /^\d+$/.test(e)) {
      repo.state[a] = { dirty: Number(b), dirtyAt: Number(c) || 0, localOnly: /^\d+$/.test(d) ? Number(d) : null, unresolved: Number(e) }
    }
  }
  return { now, repos }
}

type Verdict = Pick<Worktree, 'status' | 'reason' | 'idleDays' | 'dirty' | 'localOnly' | 'unresolved'>

const judge = (raw: RawRepo, wt: RawWorktree, now: number, staleDays: number): Verdict => {
  const { dirty = null, dirtyAt = 0, localOnly = null, unresolved = null } = raw.state[wt.path] ?? {}
  const last = Math.max(raw.commits[wt.branch] ?? 0, raw.active[wt.path] ?? 0, dirtyAt)
  const idleDays = last ? Math.max(0, Math.floor((now - last) / DAY)) : 0
  const base = { idleDays, dirty, localOnly, unresolved }
  if (dirty === null || wt.isPrunable) {
    return { ...base, status: 'unknown', reason: wt.isPrunable ? 'unavailable record' : 'not scanned' }
  }
  if (unresolved) return { ...base, status: 'conflict', reason: `${unresolved} unresolved` }
  if (dirty && !wt.isMain && idleDays >= RISK_DAYS) {
    return { ...base, status: 'risk', reason: `${dirty} uncommitted · ~${idleDays}d idle` }
  }
  if (dirty) return { ...base, status: 'work', reason: `${dirty} uncommitted` }
  if (localOnly === null) return { ...base, status: 'unknown', reason: 'remote comparison unknown' }
  if (localOnly) return { ...base, status: 'work', reason: `${localOnly} outside remote refs` }
  if (!last) return { ...base, status: 'unknown', reason: 'activity unknown' }
  if (idleDays >= staleDays) return { ...base, status: 'idle', reason: `idle ~${idleDays}d` }
  return { ...base, status: 'live', reason: idleDays === 0 ? 'today' : `~${idleDays}d` }
}

const RANK: Record<Status, number> = { conflict: 0, unknown: 1, risk: 2, work: 4, live: 5, idle: 6 }
const rank = (wt: Worktree): number => Math.min(RANK[wt.status], wt.isNew ? 3 : Infinity)
export const needsReview = (wt: Worktree): boolean => ['conflict', 'unknown', 'risk'].includes(wt.status)

export const count = (worktrees: readonly Worktree[], status: Status): number =>
  worktrees.filter(wt => wt.status === status).length

export const classify = (
  text: string,
  firstSeen: Record<string, number>,
  staleDays: number,
): { now: number; repos: Repo[] } => {
  const { now, repos } = parse(text)
  const built = repos
    .filter(raw => raw.worktrees.length > 0)
    .map(raw => {
      const worktrees: Worktree[] = raw.worktrees.map(wt => ({
        path: wt.path,
        repo: raw.path,
        name: basename(wt.path),
        branch: wt.branch,
        isMain: wt.isMain,
        isNew: (firstSeen[wt.path] ?? 0) > now - NEW_FOR,
        ...judge(raw, wt, now, staleDays),
      }))
      // Two worktrees with one folder name get their parent folder too.
      const dupes = new Set(worktrees.filter((wt, i) => worktrees.findIndex(other => other.name === wt.name) !== i).map(wt => wt.name))
      for (const wt of worktrees) if (dupes.has(wt.name)) wt.name = wt.path.split('/').slice(-2).join('/')
      worktrees.sort((x, y) => rank(x) - rank(y) || y.idleDays - x.idleDays || x.name.localeCompare(y.name))
      return { path: raw.path, name: basename(raw.path), worktrees }
    })
  const weight = (repo: Repo) => repo.worktrees.filter(needsReview).length * 1000 + count(repo.worktrees, 'work')
  built.sort((x, y) => weight(y) - weight(x) || x.name.localeCompare(y.name))

  return { now, repos: built }
}

// First scan seeds every path as old; later scans stamp unknown paths with now.
export const remember = (
  paths: readonly string[],
  known: Record<string, number> | undefined,
  now: number,
): { firstSeen: Record<string, number>; fresh: string[] } => {
  const firstSeen: Record<string, number> = {}
  const fresh: string[] = []
  for (const path of paths) {
    const seen = known?.[path]
    if (known && seen === undefined) fresh.push(path)
    firstSeen[path] = seen ?? (known ? now : 0)
  }
  return { firstSeen, fresh }
}

export const splitRoots = (value: unknown): string[] => {
  const roots = String(value ?? '')
    .split(',')
    .map(root => root.trim())
    .filter(Boolean)
  return roots.length ? roots : ['.']
}

export const isWorktreeCommand = (command: unknown): boolean =>
  typeof command === 'string' && /\bgit\b[^;&|]*\bworktree\s+(add|remove|prune|move)\b/.test(command)
