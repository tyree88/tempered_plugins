import { expect, mock, test } from 'claude-code/testing'
import { SCAN } from './lib.ts'
import type { On } from 'claude-code'

const NOW = 1_800_000_000
const DAY = 86_400
const SURFACES = ['terminal', 'desktop'] as const
const RISKY = '/w/app/.wt/risky'

const PANE = {
  plugin: 'worktrees',
  component: 'Pane',
  requestId: 'worktrees',
  props: {
    title: 'Worktrees',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 60 },
    view: {},
  },
} as const

const COMMAND = {
  command: 'worktrees',
  args: '',
  origin: { kind: 'composer' },
  presentation: { isFullscreen: true, columns: 120 },
} as const

const wt = (path: string, branch: string) => [`P\tworktree ${path}`, 'P\tHEAD a', `P\tbranch refs/heads/${branch}`, 'P\t']

const scanOutput = (withNew: boolean) =>
  [
    `N\t${NOW}`,
    'R\t/w/app\tmain\torigin',
    ...wt('/w/app', 'main'),
    ...wt(RISKY, 'risky'),
    ...wt('/w/app/.wt/old', 'old'),
    ...wt('/w/app/.wt/missing', 'missing'),
    ...wt('/w/app/.wt/merge', 'feature'),
    'S\t/w/app/.wt/merge\t2\t0\t0\t1',
    ...(withNew ? wt('/w/app/.wt/stripe-retry', 'claude/stripe-retry') : []),
    `B\tmain\t${NOW}\t`,
    `B\trisky\t${NOW - 41 * DAY}\t`,
    `B\told\t${NOW - 41 * DAY}\t`,
    `B\tclaude/stripe-retry\t${NOW}\t`,
    `S\t/w/app\t0\t0\t0\t0`,
    `S\t${RISKY}\t2\t${NOW - 41 * DAY}\t0\t0`,
    'S\t/w/app/.wt/old\t0\t0\t0\t0',
    `S\t/w/app/.wt/stripe-retry\t0\t0\t0\t0`,
  ].join('\n')

const done = (stdout = '') => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })

// Only the inventory script is expected. All other process calls fail the test.
const world = (on: On) => {
  mock.store(on)
  const clock = mock.clock(on)
  const state = { withNew: false, truncated: false, toasts: [] as string[], unexpected: [] as string[] }
  on('process.run', (_, e) => {
    if (e.argv[0] !== 'sh' || e.argv[2] !== SCAN) state.unexpected.push(e.argv.join(' '))
    const result = done(scanOutput(state.withNew))
    result.value.isStdoutTruncated = state.truncated
    return result
  })
  on('ui.toast', (_, e) => {
    state.toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.status', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('classic.WorktreeCreate', () => ({}))
  return { clock, state }
}

test('inventory shows conflicts and incomplete scans, filters idle rows and observes new worktrees', async ($, on) => {
  const { clock, state } = world(on)
  await $.command.run(COMMAND)
  await clock.advance(10)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ text: /1 conflicted/ })).toBeDefined()
    expect(await ui.find({ text: /1 unknown/ })).toBeDefined()
    expect(await ui.find({ text: /2 uncommitted · ~41d idle/ })).toBeDefined()
    await ui.press({ key: '/w/app/.wt/merge' })
    expect(await ui.find({ text: /1 unresolved/ })).toBeDefined()
    await ui.press({ key: '/w/app/.wt/merge' })
    await ui.press({ key: 'filter' })
    expect(await ui.find({ text: /not scanned/ })).toBeDefined()
    expect(await ui.find({ text: /idle ~41d/ })).toBeUndefined()
    await ui.press({ key: 'filter' })
    await ui.unmount()
  }
  expect(state.toasts).toHaveLength(0)

  state.withNew = true
  await $.classic.WorktreeCreate({ name: 'stripe-retry' })
  await clock.advance(3_000)
  await clock.settle()
  expect(state.unexpected).toEqual([])
  expect(state.toasts).toEqual(['New worktree: app / stripe-retry'])
})

test('truncated output invalidates the previous inventory', async ($, on) => {
  const { clock, state } = world(on)
  await $.command.run(COMMAND)
  await clock.advance(10)
  state.truncated = true
  await $.command.run(COMMAND)
  await clock.advance(10)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ text: /Incomplete results/ })).toBeDefined()
  expect(await ui.find({ text: /1 conflicted/ })).toBeUndefined()
  await ui.unmount()
})
