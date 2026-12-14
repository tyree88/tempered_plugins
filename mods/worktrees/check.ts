// Classifier checks and local Git fixture. Run node check.ts with Node 23.6+.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SCAN, classify, isWorktreeCommand, remember, splitRoots } from './hooks/lib.ts'

const DAY = 86_400
const now = 1_800_000_000
const ago = (days: number) => String(now - days * DAY)
const lines = (...rows: string[][]) => rows.map(row => row.join('\t')).join('\n')
const wt = (path: string, branch: string, ...extra: string[]) => [
  ['P', `worktree ${path}`],
  ['P', 'HEAD a'],
  ['P', branch ? `branch refs/heads/${branch}` : 'detached'],
  ...extra.map(line => ['P', line]),
  ['P', ''],
]

// One repo with a remote, one worktree per row of the status ladder.
const scan = lines(
  ['N', String(now)],
  ['R', '/w/app'],
  ...wt('/w/app', 'main'),
  ...wt('/w/app/.wt/risky', 'risky'),
  ...wt('/w/app/.wt/busy', 'busy'),
  ...wt('/w/app/.wt/local', 'local'),
  ...wt('/w/app/.wt/done', 'done'),
  ...wt('/w/app/.wt/gone', 'gone'),
  ...wt('/w/app/.wt/old', 'old'),
  ...wt('/w/app/.wt/fresh', 'fresh'),
  ...wt('/w/app/.wt/missing', 'missing'),
  ...wt('/w/app/.wt/unresolved', 'feature'),
  ...wt('/w/app/.wt/lost', 'lost', 'prunable gitdir file points to non-existent location'),
  ['B', 'main', ago(40)],
  ['B', 'risky', ago(41)],
  ['B', 'busy', ago(30)],
  ['B', 'local', ago(60)],
  ['B', 'done', ago(5)],
  ['B', 'gone', ago(1)],
  ['B', 'old', ago(20)],
  ['B', 'fresh', ago(30)],
  ['B', 'lost', ago(0)],
  ['A', '/w/app/.wt/fresh', String(now - 60)],
  ['S', '/w/app', '3', ago(50), '0', '0'],
  ['S', '/w/app/.wt/risky', '4', ago(41), '0', '0'],
  ['S', '/w/app/.wt/busy', '2', ago(1), '0', '0'],
  ['S', '/w/app/.wt/local', '0', '0', '2', '0'],
  ['S', '/w/app/.wt/done', '0', '0', '0', '0'],
  ['S', '/w/app/.wt/gone', '0', '0', '0', '0'],
  ['S', '/w/app/.wt/old', '0', '0', '0', '0'],
  ['S', '/w/app/.wt/fresh', '0', '0', '0', '0'],
  ['S', '/w/app/.wt/unresolved', '2', ago(30), '0', '1'],
  ['R', '/w/empty'],
)

const { repos } = classify(scan, { '/w/app/.wt/fresh': now - 60 }, 14)
const byName = Object.fromEntries(repos[0]!.worktrees.map(one => [one.name, one]))
const verdict = (name: string) => `${byName[name]!.status} ${byName[name]!.reason}`

assert.equal(repos.length, 1, 'a repo with no worktrees is dropped')
assert.equal(verdict('risky'), 'risk 4 uncommitted · ~41d idle')
assert.equal(verdict('busy'), 'work 2 uncommitted')
assert.equal(verdict('app'), 'work 3 uncommitted')
assert.equal(verdict('local'), 'work 2 outside remote refs')
assert.equal(verdict('done'), 'live ~5d')
assert.equal(verdict('gone'), 'live ~1d')
assert.equal(verdict('old'), 'idle idle ~20d')
assert.equal(verdict('fresh'), 'live today')
assert.equal(byName.fresh!.isNew, true)
assert.equal(verdict('lost'), 'unknown unavailable record')
assert.equal(verdict('missing'), 'unknown not scanned')
assert.equal(byName.missing!.dirty, null)
assert.equal(verdict('unresolved'), 'conflict 1 unresolved')
assert.equal(repos[0]!.worktrees[0]!.name, 'unresolved')

// Duplicate folder names get their parent folder.
const dupes = lines(['N', String(now)], ['R', '/w/a'], ...wt('/w/a', 'main'), ...wt('/w/x/a', 'b'))
assert.deepEqual(classify(dupes, {}, 14).repos[0]!.worktrees.map(one => one.name).sort(), ['w/a', 'x/a'])

// Seed scan stamps nothing as new; a later scan stamps only unknown paths.
assert.deepEqual(remember(['/a', '/b'], undefined, now), { firstSeen: { '/a': 0, '/b': 0 }, fresh: [] })
assert.deepEqual(remember(['/a', '/c'], { '/a': 0, '/b': 0 }, now), { firstSeen: { '/a': 0, '/c': now }, fresh: ['/c'] })

assert.deepEqual(splitRoots(''), ['.'])
assert.deepEqual(splitRoots(' ~/code , /srv/repos '), ['~/code', '/srv/repos'])

assert.equal(isWorktreeCommand('git worktree add ../x -b x'), true)
assert.equal(isWorktreeCommand('cd app && git -C . worktree remove ../x'), true)
assert.equal(isWorktreeCommand('git worktree list'), false)
assert.equal(isWorktreeCommand('echo worktree add; git status'), false)

// A disposable, single-checkout repo. Do not inherit a caller's Git paths or hooks.
const root = mkdtempSync(join(import.meta.dirname, 'fixture with spaces-'))
const env = {
  PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_OPTIONAL_LOCKS: '0',
}
const git = (args: string[], input = '') =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8', env, input }).trim()
const readInventory = () => {
  const output = execFileSync('sh', ['-c', SCAN, 'sh', root], { cwd: root, encoding: 'utf8', env })
  const result = classify(output, {}, 14)
  assert.equal(result.repos.length, 1)
  return result.repos[0]!.worktrees[0]!
}

try {
  git(['init', '-q', '-b', 'main'])
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'seed'])
  const head = git(['rev-parse', 'HEAD'])
  const initial = readInventory()
  assert.equal(initial.status, 'unknown')
  assert.equal(initial.localOnly, null)
  assert.equal(initial.dirty, 0)
  git(['update-ref', '--no-deref', 'HEAD', head])
  assert.equal(readInventory().branch, '')
  git(['update-ref', 'refs/remotes/origin/main', head])
  assert.equal(readInventory().localOnly, 0)

  // Put unresolved entries after the mtime sample. Both AA and UU must count.
  const blob = (str: string) => git(['hash-object', '-w', '--stdin'], str)
  const [base, ours, theirs] = ['base', 'ours', 'theirs'].map(blob)
  const entries = Array.from({ length: 205 }, (_, i) => `100644 ${ours} 0\tfile-${i}`)
  entries.push(`100644 ${ours} 2\tz-aa`, `100644 ${theirs} 3\tz-aa`,
    `100644 ${base} 1\tz-uu`, `100644 ${ours} 2\tz-uu`, `100644 ${theirs} 3\tz-uu`)
  git(['update-index', '--index-info'], entries.join('\n') + '\n')
  writeFileSync(join(root, 'untracked.txt'), 'local changes')
  const index = join(root, '.git', 'index')
  const before = readFileSync(index)
  const status = git(['status', '--porcelain'])
  const inventory = readInventory()
  assert.equal(inventory.status, 'conflict')
  assert.equal(inventory.unresolved, 2)
  assert.equal(inventory.dirty, 208)
  assert.deepEqual(readFileSync(index), before)
  assert.equal(git(['status', '--porcelain']), status)
  assert.equal(git(['rev-parse', 'HEAD']), head)

  // A failed git status must never turn into a clean checkout.
  writeFileSync(index, 'broken index')
  assert.equal(readInventory().status, 'unknown')
  assert.equal(readInventory().dirty, null)
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log('Worktree inventory checks passed')
