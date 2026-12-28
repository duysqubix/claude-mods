import { expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import type { On, ProcessRunResult, PromptSubmitResult } from 'claude-code'

const BAND = {
  plugin: 'setup-check',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 100, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const
const AMBER = '#f3b23c'
const HOME = '/home/me'
const REPO = `${HOME}/.repos/ai-setup`

// The computer as the mod finds it: whether the repo is there and the remote answers, what git says, and the plugins
// settings.json turns on beside those installed.
type World = {
  hasRepo: boolean
  isOnline: boolean
  status: string // git status --porcelain
  counts: string // git rev-list --left-right --count: not pushed, then to pull
  enabled: Record<string, boolean>
  installed: string[]
  declared?: Record<string, { source: { ref?: string } }> // settings.json extraKnownMarketplaces
  record?: Record<string, { source: { ref?: string } }> // plugins/known_marketplaces.json
  offers?: Record<string, { name: string; version: string }[]> // each list's clone: marketplace.json
  version?: string // the version installed of every installed plugin
  refusal?: string // why a prompt for Claude does not enter
}
const IN_STEP: World = {
  hasRepo: true,
  isOnline: true,
  status: '',
  counts: '0\t0\n',
  enabled: { 'heartbeat@claude-mods': true, 'old@claude-mods': false },
  installed: ['heartbeat@claude-mods'],
}

const ran = (stdout: string): { value: ProcessRunResult } => ({
  value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
})

// Stands for the engine beneath the mod: the files and git of the computer `world` describes, the repo at `dir`.
// Returns the clock, the git commands run, without `git -C <dir>`, the prompts sent to Claude and the toasts.
const engine = (on: On, world: World, dir = REPO) => {
  const clock = mock.clock(on)
  const runs: string[] = []
  const asked: string[] = []
  const toasts: string[] = []
  mock.env(on, { HOME })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.toast', (_, e) => {
    toasts.push(String(e.text))

    return { value: undefined }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('prompt.submit', (_, e): PromptSubmitResult => {
    if (world.refusal) return { drop: world.refusal }
    asked.push(e.text)

    return { text: e.text }
  })
  on('command.register', () => ({ value: { command: 'setup-check' } }))
  on('fs.exists', (_, e) => ({ value: world.hasRepo && e.path === dir }))
  on('fs.read', (_, e) => {
    if (e.path === `${HOME}/.claude/settings.json`) return { value: JSON.stringify({ enabledPlugins: world.enabled, extraKnownMarketplaces: world.declared }) }
    if (e.path === `${HOME}/.claude/plugins/installed_plugins.json`) {
      return { value: JSON.stringify({ version: 2, plugins: Object.fromEntries(world.installed.map(p => [p, [{ version: world.version }]])) }) }
    }
    if (world.record && e.path === `${HOME}/.claude/plugins/known_marketplaces.json`) return { value: JSON.stringify(world.record) }
    const list = /\/marketplaces\/([^/]+)\/\.claude-plugin\/marketplace\.json$/.exec(e.path)?.[1]
    if (list && world.offers?.[list]) return { value: JSON.stringify({ plugins: world.offers[list] }) }
    throw new Error(`ENOENT: ${e.path}`)
  })
  on('process.run', (_, e) => {
    expect(e.argv.slice(0, 3)).toEqual(['git', '-C', dir])
    const args = e.argv.slice(3).join(' ')
    runs.push(args)
    if (args === 'fetch --quiet') {
      // Offline, a fetch runs until its timeout and the call rejects.
      if (!world.isOnline) throw new Error('timed out after 20000 ms')

      return ran('')
    }
    if (args === 'status --porcelain') return ran(world.status)
    if (args === 'rev-list --left-right --count HEAD...@{u}') return ran(world.counts)
    throw new Error(`git ${args} is no check of the mod's`)
  })

  return { clock, runs, asked, toasts }
}

const start = async ($: Engine, clock: MockClock) => {
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
}

// What the band says and its color; undefined when it shows nothing.
const band = async ($: Engine, hasSurvey = false) => {
  const ui = await $.ui.mount({ ...BAND, props: { ...BAND.props, hasSurvey }, surface: 'terminal' })
  const row = await ui.find({ type: 'Text' })
  await ui.unmount()

  return row === undefined ? undefined : { text: row.text, color: row.props.color }
}

// The numbered steps of a prompt sent to Claude.
const steps = (prompt: string | undefined) => (prompt ?? '').split('\n').filter(line => /^\d+\. /.test(line))

// What the command shows, once the prompt it sends has gone out. No test plays the person's own typing, so here the
// prompt always goes the way of a command run from elsewhere: after the command has ended.
const command = async ($: Engine, clock: MockClock) => {
  const { text } = await $.command.run({ command: 'setup-check', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  await clock.advance(0)
  await clock.settle()

  return text
}

test('in step, nothing shows and Claude is not asked; the check every 15 minutes shows what changed since', async ($, on) => {
  const world = { ...IN_STEP }
  const { clock, runs, asked } = engine(on, world)
  await start($, clock)
  expect(runs).toEqual(['fetch --quiet', 'status --porcelain', 'rev-list --left-right --count HEAD...@{u}'])
  expect(await band($)).toBeUndefined()
  expect(await command($, clock)).toBe('In step with `~/.repos/ai-setup`: nothing to commit, push or pull, no plugin missing and no pinned plugin list off its version.')
  expect(asked).toEqual([])

  world.counts = '0\t2\n'
  await clock.advance(15 * 60_000 - 1)
  expect(await band($)).toBeUndefined()
  await clock.advance(1)
  expect(await band($)).toEqual({ text: '● OUT OF STEP  2 behind · /setup-check', color: AMBER })
})

test('changes not committed, commits not pushed, commits to pull and a missing plugin show in one amber row', async ($, on) => {
  const { clock } = engine(on, {
    ...IN_STEP,
    status: ' M CLAUDE.md\n?? hooks/new.sh\n',
    counts: '1\t3\n',
    enabled: { ...IN_STEP.enabled, 'recap-box@claude-mods': true },
  })
  await start($, clock)
  expect(await band($)).toEqual({
    text: '● OUT OF STEP  2 changes not committed · 1 not pushed · 3 behind · 1 plugin missing · /setup-check',
    color: AMBER,
  })
  // A survey has the band.
  expect(await band($, true)).toBeUndefined()
})

test('offline, the fetch fails without a crash and nothing is said of commits to pull', async ($, on) => {
  // Counts from an earlier fetch say 4 to pull; offline, they go uncounted.
  const world = { ...IN_STEP, isOnline: false, counts: '0\t4\n' }
  const { clock } = engine(on, world)
  await start($, clock)
  expect(await band($)).toBeUndefined()
  expect(await command($, clock)).toBe('In step with `~/.repos/ai-setup` as far as this computer knows: the remote could not be reached to look for commits to pull.')

  world.status = ' M settings.json\n'
  expect(await command($, clock)).toBe('Out of step with `~/.repos/ai-setup`: 1 change not committed. The remote could not be reached, so commits to pull are not counted.')
  expect(await band($)).toEqual({ text: '● OUT OF STEP  1 change not committed · /setup-check', color: AMBER })
})

test('with no repo folder, nothing runs and nothing shows; the command says there is no setup repo', async ($, on) => {
  const { clock, runs } = engine(on, { ...IN_STEP, hasRepo: false, enabled: { 'recap-box@claude-mods': true } })
  await start($, clock)
  expect(await band($)).toBeUndefined()
  expect(await command($, clock)).toBe('No setup repo at `~/.repos/ai-setup`, so there is nothing to check. Its path is under setup-check in /config.')
  expect(runs).toEqual([])
})

test('the command has Claude take the fixes, in order', async ($, on) => {
  const world: World = { ...IN_STEP, status: ' M CLAUDE.md\n', counts: '1\t3\n', enabled: { ...IN_STEP.enabled, 'recap-box@claude-mods': true } }
  const { clock, asked } = engine(on, world)
  await start($, clock)
  const off = 'Out of step with `~/.repos/ai-setup`: 1 change not committed · 1 not pushed · 3 behind · 1 plugin missing (recap-box@claude-mods).'
  // The person sees what is off; Claude gets it with the steps.
  expect(await command($, clock)).toBe(off)
  expect(asked).toHaveLength(1)
  expect(asked[0]).toContain(off)
  // Both ways at once: commit, take the other computers' commits under this one's, push, then install and check.
  const all = steps(asked[0])
  expect(all).toHaveLength(5)
  expect(all[0]).toContain('`git -C ~/.repos/ai-setup diff`')
  expect(all[1]).toContain('`git -C ~/.repos/ai-setup pull --rebase --autostash`')
  expect(all[2]).toContain('`git -C ~/.repos/ai-setup push`')
  expect(all[3]).toContain('`sh ~/.repos/ai-setup/setup.sh`')
  expect(all[4]).toContain('`git -C ~/.repos/ai-setup status -sb`')

  // Only behind: a fast-forward pull, then the install; nothing to commit or push.
  Object.assign(world, { status: '', counts: '0\t3\n', enabled: IN_STEP.enabled })
  await command($, clock)
  const behind = steps(asked[1])
  expect(behind).toHaveLength(3)
  expect(behind[0]).toContain('`git -C ~/.repos/ai-setup pull --ff-only`')
  expect(behind[1]).toContain('`sh ~/.repos/ai-setup/setup.sh`')
})

test('a prompt that does not enter is said, with the reason', async ($, on) => {
  const { clock, toasts } = engine(on, { ...IN_STEP, counts: '0\t3\n', refusal: 'host limit reached' })
  await start($, clock)
  expect(await command($, clock)).toBe('Out of step with `~/.repos/ai-setup`: 3 behind.')
  expect(toasts).toEqual(['Claude was not asked to fix the setup: host limit reached'])
})

test('the band goes once a turn has fixed what was off; in step, a turn runs no check', async ($, on) => {
  const world = { ...IN_STEP, counts: '0\t3\n' }
  const { clock, runs } = engine(on, world)
  await start($, clock)
  expect(await band($)).toEqual({ text: '● OUT OF STEP  3 behind · /setup-check', color: AMBER })
  const end = async () => {
    await $.turn.complete({ turnId: 't1', answer: 'Done.', reason: 'answer', durationMs: 1, isAborted: false })
    await clock.settle()
  }

  world.counts = '0\t0\n'
  await end()
  expect(await band($)).toBeUndefined()
  expect(runs).toHaveLength(6)
  await end()
  expect(runs).toHaveLength(6)
})

test('the repo path set in /config is the one checked', { options: { repo: '/srv/setup' } }, async ($, on) => {
  const { clock, runs, asked } = engine(on, { ...IN_STEP, counts: '2\t0\n' }, '/srv/setup')
  await start($, clock)
  expect(runs).toHaveLength(3)
  expect(await band($)).toEqual({ text: '● OUT OF STEP  2 not pushed · /setup-check', color: AMBER })
  await command($, clock)
  expect(steps(asked[0])[0]).toContain('git -C /srv/setup push')
})

// A list pinned to v15.17.0 whose plugin is installed at 15.17.0.
const PINNED: World = {
  ...IN_STEP,
  enabled: { 'claude-mem@thedotmack': true },
  installed: ['claude-mem@thedotmack'],
  version: '15.17.0',
  declared: { thedotmack: { source: { ref: 'v15.17.0' } } },
  record: { thedotmack: { source: { ref: 'v15.17.0' } } },
  offers: { thedotmack: [{ name: 'claude-mem', version: '15.17.0' }] },
}

test('a pinned list on its pin is quiet', async ($, on) => {
  const { clock } = engine(on, PINNED)
  await start($, clock)
  expect(await band($)).toBeUndefined()
})

test('a pinned list whose record lacks the ref waits for a restart', async ($, on) => {
  const { clock, asked } = engine(on, { ...PINNED, record: { thedotmack: { source: {} } } })
  await start($, clock)
  expect(await band($)).toEqual({ text: '● OUT OF STEP  1 pinned plugin list off its version · /setup-check', color: AMBER })
  expect(await command($, clock)).toBe('Out of step with `~/.repos/ai-setup`: 1 pinned plugin list off its version (thedotmack).')
  expect(steps(asked[0])[0]).toContain('tell me to start a new session')
})

test('a pinned list whose clone offers another version than the installed one needs an update', async ($, on) => {
  const { clock, asked } = engine(on, { ...PINNED, offers: { thedotmack: [{ name: 'claude-mem', version: '17.3.1' }] } })
  await start($, clock)
  expect(await band($)).toEqual({ text: '● OUT OF STEP  1 pinned plugin list off its version · /setup-check', color: AMBER })
  expect(await command($, clock)).toBe('Out of step with `~/.repos/ai-setup`: 1 pinned plugin list off its version (thedotmack).')
  expect(steps(asked[0])[0]).toContain('`claude plugin marketplace update thedotmack`')
})

test('an unpinned list offering a newer version is quiet', async ($, on) => {
  const { clock } = engine(on, {
    ...PINNED,
    declared: { thedotmack: { source: {} } },
    record: undefined,
    offers: { thedotmack: [{ name: 'claude-mem', version: '17.3.1' }] },
  })
  await start($, clock)
  expect(await band($)).toBeUndefined()
})

test('a pinned list with no record at all and no clone file is off, without a crash', async ($, on) => {
  // No record: restart. Record but no clone file: nothing to compare, quiet.
  const { clock } = engine(on, { ...PINNED, record: undefined, offers: undefined })
  await start($, clock)
  expect(await band($)).toEqual({ text: '● OUT OF STEP  1 pinned plugin list off its version · /setup-check', color: AMBER })
})

test('a pinned list with a record but no clone file is quiet', async ($, on) => {
  const { clock } = engine(on, { ...PINNED, offers: undefined })
  await start($, clock)
  expect(await band($)).toBeUndefined()
})
