import { atom, read, update } from 'claude-code'
import type { EngineInterface, PluginOptions, Register } from 'claude-code'

import type { Snapshot, Status, Worktree } from '../types'
import { SCAN, classify, count, isWorktreeCommand, needsReview, remember, splitRoots } from './lib.ts'

const PANE = 'worktrees'
const TITLE = 'Worktrees'
// A full pass runs git status in every worktree (~20 s for ~200); events trigger extra passes.
const POLL_MS = 180_000
// The engine creates the worktree after classic.WorktreeCreate's chain; look a moment later.
const SETTLE_MS = 2_500
const SEEN_KEY = 'firstSeen'
const RISK_KEY = 'riskSeen'

const snapshotRef = { plugin: 'worktrees', key: 'snapshot' } as const
const riskOnlyRef = { plugin: 'worktrees', key: 'isRiskOnly' } as const
const scanningRef = { plugin: 'worktrees', key: 'isScanning' } as const
const selectedRef = { plugin: 'worktrees', key: 'selected' } as const
const snapshotAtom = atom(snapshotRef, null as Snapshot | null)
const riskOnlyAtom = atom(riskOnlyRef, false)
const scanningAtom = atom(scanningRef, false)
const selectedAtom = atom(selectedRef, null as string | null)

const GLYPH: Record<Status, string> = { conflict: '!', unknown: '?', risk: '!', work: '●', live: '·', idle: '·' }
const COLOR: Record<Status, 'error' | 'warning' | undefined> = {
  conflict: 'error', unknown: 'warning', risk: 'error', work: 'warning', live: undefined, idle: undefined,
}

const lastLine = (text: string): string => text.trim().split('\n').pop() ?? ''
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

// ---- Scan ----

// shortcut: a module variable, so a hot reload mid-scan can start a second one; harmless.
let inFlight: Promise<void> | undefined

const scan = ($: EngineInterface, options: PluginOptions): Promise<void> => {
  inFlight ??= runScan($, options).finally(() => (inFlight = undefined))
  return inFlight
}

const runScan = async ($: EngineInterface, options: PluginOptions): Promise<void> => {
  await update($, scanningAtom, () => true)
  try {
    const roots = splitRoots(options.roots)
    const staleDays = Number(options.staleDays) || 14
    const ran = await $.process.run(['sh', '-c', SCAN, 'sh', ...roots], { timeoutMs: 300_000 })
    if (ran.isStdoutTruncated) throw new Error('Incomplete results. Choose fewer roots.')
    if (ran.exitCode !== 0) throw new Error(lastLine(ran.stderr) || `scan exited ${ran.exitCode}`)
    const warning = lastLine(ran.stderr)
    const known = (await $.store.get(SEEN_KEY)) as Record<string, number> | undefined
    const first = classify(ran.stdout, known ?? {}, staleDays)
    const paths = first.repos.flatMap(repo => repo.worktrees.map(wt => wt.path))
    const { firstSeen, fresh } = remember(paths, known, first.now)
    if (!warning) await $.store.set(SEEN_KEY, firstSeen)

    const { now, repos } = classify(ran.stdout, firstSeen, staleDays)
    await update($, snapshotAtom, () => ({ now, repos, error: warning }))
    if (warning) {
      $.ui.status('worktrees: incomplete scan')
      return
    }

    const all = repos.flatMap(repo => repo.worktrees)
    const label = (wt: Worktree) => `${repos.find(repo => repo.path === wt.repo)?.name ?? '?'} / ${wt.name}`
    const flagged = all.filter(needsReview)
    $.ui.status(flagged.length ? `worktrees: ${flagged.length} for review` : undefined)

    // Toast a worktree once, when it needs review; the first pass only records.
    const seenRisk = (await $.store.get(RISK_KEY)) as string[] | undefined
    const turned = seenRisk ? flagged.filter(wt => !seenRisk.includes(wt.path)) : []
    await $.store.set(RISK_KEY, flagged.map(wt => wt.path))
    if (turned.length === 1 && turned[0]) {
      const wt = turned[0]
      $.ui.toast(`Review: ${label(wt)}, ${wt.reason}. /worktrees for details.`, { timeoutMs: 10_000 })
    } else if (turned.length > 1) {
      $.ui.toast(`${turned.length} worktrees need review. /worktrees for details.`, { timeoutMs: 10_000 })
    }

    const created = fresh.map(path => all.find(wt => wt.path === path)).filter(wt => wt !== undefined)
    if (created.length === 1 && created[0]) $.ui.toast(`New worktree: ${label(created[0])}`, { timeoutMs: 8_000 })
    else if (created.length > 1) $.ui.toast(`${created.length} new worktrees: ${created.slice(0, 3).map(label).join(', ')}`, { timeoutMs: 8_000 })
  } catch (error) {
    $.ui.status('worktrees: scan failed')
    await update($, snapshotAtom, () => ({ now: 0, repos: [], error: message(error) }))
  } finally {
    await update($, scanningAtom, () => false)
  }
}

// Unasked opens may be refused (narrow terminal, a hook); the pane just stays closed.
const openPane = ($: EngineInterface) => void $.ui.open({ id: PANE, title: TITLE }).catch(() => undefined)

const ago = (now: number): string => {
  const minutes = Math.max(0, Math.round((Date.now() / 1000 - now) / 60))
  return minutes < 1 ? 'just now' : minutes < 60 ? `${minutes}m ago` : `${Math.round(minutes / 60)}h ago`
}

export const register: Register = (on, options) => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'worktrees', description: 'Open the worktrees pane and rescan' })
    openPane($)
    void scan($, options)
    $.clock.every(POLL_MS, () => void scan($, options))

    return next(e)
  })

  on('command.run', { command: 'worktrees' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE })
    $.clock.after(1, () => void scan($, options))

    return { text: 'Worktrees pane opened; rescanning.' }
  })

  // Creation hook: EnterWorktree, an isolated Agent and `claude --worktree` all raise it.
  // Observe only: the settings hooks beneath decide, and a failure here never blocks them.
  on('classic.WorktreeCreate', async ($, e, next) => {
    const done = await next(e)
    $.clock.after(SETTLE_MS, () => void scan($, options))
    return done
  }).catch(($, e, next) => next(e))

  on('classic.WorktreeRemove', async ($, e, next) => {
    const done = await next(e)
    $.clock.after(SETTLE_MS, () => void scan($, options))
    return done
  }).catch(($, e, next) => next(e))

  // `git worktree add` typed through Bash raises no hook of its own.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const ran = await next(e)
    if (isWorktreeCommand(e.command)) void scan($, options)
    return ran
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const snapshot = await read($, snapshotAtom)
    const isRiskOnly = await read($, riskOnlyAtom)
    const isScanning = await read($, scanningAtom)
    const selected = await read($, selectedAtom)

    if (!snapshot) return <Text dimColor>Scanning repos for worktrees…</Text>

    const all = snapshot.repos.flatMap(repo => repo.worktrees)
    const risk = count(all, 'risk')
    const work = count(all, 'work')
    const conflicts = count(all, 'conflict')
    const unknown = count(all, 'unknown')
    const fresh = all.filter(wt => wt.isNew).length
    const repos = snapshot.repos
      .map(repo => ({ ...repo, worktrees: isRiskOnly ? repo.worktrees.filter(needsReview) : repo.worktrees }))
      .filter(repo => repo.worktrees.length > 0)

    const detail = (wt: Worktree) => (
      <Box key={`detail:${wt.path}`} flexDirection="column" marginLeft={2} marginBottom={1}>
        <Text dimColor wrap="wrap">{wt.path}</Text>
        <Text wrap="wrap">{wt.branch || 'detached HEAD'}{wt.isMain ? ' · main checkout' : ''}</Text>
        <Text wrap="wrap">
          {wt.dirty ?? '?'} uncommitted · {wt.unresolved ?? '?'} unresolved · {wt.localOnly ?? '?'} commits outside remote refs
        </Text>
      </Box>
    )

    const row = (wt: Worktree) => {
      const color = COLOR[wt.status]
      const isOpen = selected === wt.path
      return [
        <Button key={wt.path} plain onPress={() => update($, selectedAtom, cur => (cur === wt.path ? null : wt.path))}>
          <Text color={color} dimColor={wt.status === 'idle'} bold={needsReview(wt)}>
            {isOpen ? '▾' : GLYPH[wt.status]} {wt.name}{wt.branch ? '' : ' · detached HEAD'}
          </Text>
          {wt.isNew ? <Text color="suggestion" bold> new</Text> : null}
          <Text color={color} dimColor={!color}> {wt.reason}</Text>
        </Button>,
        isOpen ? detail(wt) : null,
      ]
    }

    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text wrap="wrap">
            <Text bold>{all.length} worktrees</Text>
            {conflicts ? <Text color="error" bold> · {conflicts} conflicted</Text> : null}
            {unknown ? <Text color="warning"> · {unknown} unknown</Text> : null}
            {risk ? <Text color="error"> · {risk} idle with changes</Text> : null}
            {work ? <Text color="warning"> · {work} holding work</Text> : null}
            {fresh ? <Text color="suggestion" bold> · {fresh} new</Text> : null}
          </Text>
          {snapshot.error ? (
            <Text color="error" wrap="wrap">{snapshot.now ? 'Incomplete scan' : 'Scan failed'}: {snapshot.error}</Text>
          ) : (
            <Text dimColor>{isScanning ? 'Scanning…' : `${snapshot.repos.length} repos · scanned ${ago(snapshot.now)}`}</Text>
          )}
          <Box flexDirection="row" columnGap={2}>
            <Button key="filter" hotkey="r" onPress={() => update($, riskOnlyAtom, value => !value)}>
              {isRiskOnly ? 'Show all' : 'Show conflicts, unknown and idle changes'}
            </Button>
            <Button key="rescan" hotkey="s" onPress={() => $.clock.after(1, () => void scan($, options))}>
              Rescan now
            </Button>
          </Box>
        </Box>

        {snapshot.repos.length === 0 && !snapshot.error ? (
          <Text dimColor wrap="wrap">No git repos found. Set the folders to scan under /config, worktrees, Roots.</Text>
        ) : null}
        {isRiskOnly && repos.length === 0 && snapshot.repos.length > 0 ? <Text color="success">No matching worktrees.</Text> : null}

        {repos.map(repo => {
          const flagged = repo.worktrees.filter(needsReview)
          return (
            <Box key={repo.path} flexDirection="column">
              <Box flexDirection="row" columnGap={1}>
                <Text wrap="truncate-end">
                  <Text bold>{repo.name}</Text>
                  <Text dimColor> {repo.worktrees.length}</Text>
                  {flagged.length ? <Text color="error"> · {flagged.length} for review</Text> : null}
                </Text>
              </Box>
              {repo.worktrees.flatMap(row)}
            </Box>
          )
        })}
      </Box>
    )
  })
}
