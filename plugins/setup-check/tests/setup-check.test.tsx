import { expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import type { On, ProcessRunResult } from 'claude-code'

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
// Returns the clock and the git commands run, without `git -C <dir>`.
const engine = (on: On, world: World, dir = REPO) => {
  const clock = mock.clock(on)
  const runs: string[] = []
  mock.env(on, { HOME })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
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

  return { clock, runs }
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

const command = async ($: Engine) =>
  (await $.command.run({ command: 'setup-check', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })).text

test('in step, nothing shows; the check every 15 minutes shows what changed since', async ($, on) => {
  const world = { ...IN_STEP }
  const { clock, runs } = engine(on, world)
  await start($, clock)
  expect(runs).toEqual(['fetch --quiet', 'status --porcelain', 'rev-list --left-right --count HEAD...@{u}'])
  expect(await band($)).toBeUndefined()
  expect(await command($)).toBe('In step with `~/.repos/ai-setup`: nothing to commit, push or pull, no plugin missing and no pinned plugin list off its version.')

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
  expect(await command($)).toBe('In step with `~/.repos/ai-setup` as far as this computer knows: the remote could not be reached to look for commits to pull.')

  world.status = ' M settings.json\n'
  expect(await command($)).toBe(
    [
      'Out of step with `~/.repos/ai-setup`: 1 change not committed. The remote could not be reached, so commits to pull are not counted. To fix it, run in a shell:',
      '',
      '```sh',
      "# send this computer's changes: read git -C ~/.repos/ai-setup diff first, then put what you changed in place of ...",
      'git -C ~/.repos/ai-setup add -A && git -C ~/.repos/ai-setup commit -m "..." && git -C ~/.repos/ai-setup push',
      '```',
    ].join('\n'),
  )
  expect(await band($)).toEqual({ text: '● OUT OF STEP  1 change not committed · /setup-check', color: AMBER })
})

test('with no repo folder, nothing runs and nothing shows; the command says there is no setup repo', async ($, on) => {
  const { clock, runs } = engine(on, { ...IN_STEP, hasRepo: false, enabled: { 'recap-box@claude-mods': true } })
  await start($, clock)
  expect(await band($)).toBeUndefined()
  expect(await command($)).toBe('No setup repo at `~/.repos/ai-setup`, so there is nothing to check. Its path is under setup-check in /config.')
  expect(runs).toEqual([])
})

test('the command gives the fixes in the order to run them', async ($, on) => {
  const world = { ...IN_STEP, status: ' M CLAUDE.md\n', counts: '1\t3\n', enabled: { ...IN_STEP.enabled, 'recap-box@claude-mods': true } }
  const { clock } = engine(on, world)
  await start($, clock)
  // Both ways at once: commit, take the other computers' commits under this one's, push, then install.
  expect(await command($)).toBe(
    [
      'Out of step with `~/.repos/ai-setup`: 1 change not committed · 1 not pushed · 3 behind · 1 plugin missing (recap-box@claude-mods). To fix it, run in a shell:',
      '',
      '```sh',
      "# send this computer's changes: read git -C ~/.repos/ai-setup diff first, then put what you changed in place of ...",
      'git -C ~/.repos/ai-setup add -A && git -C ~/.repos/ai-setup commit -m "..." && git -C ~/.repos/ai-setup pull --rebase && git -C ~/.repos/ai-setup push',
      '# install what the setup lists',
      'sh ~/.repos/ai-setup/setup.sh',
      '```',
    ].join('\n'),
  )

  // Only behind: a fast-forward pull, then the install.
  Object.assign(world, { status: '', counts: '0\t3\n', enabled: IN_STEP.enabled })
  expect(await command($)).toBe(
    [
      'Out of step with `~/.repos/ai-setup`: 3 behind. To fix it, run in a shell:',
      '',
      '```sh',
      '# take the changes from your other computers',
      'git -C ~/.repos/ai-setup pull --ff-only',
      '# install what the setup lists',
      'sh ~/.repos/ai-setup/setup.sh',
      '```',
    ].join('\n'),
  )
})

test('the repo path set in /config is the one checked', { options: { repo: '/srv/setup' } }, async ($, on) => {
  const { clock, runs } = engine(on, { ...IN_STEP, counts: '2\t0\n' }, '/srv/setup')
  await start($, clock)
  expect(runs).toHaveLength(3)
  expect(await band($)).toEqual({ text: '● OUT OF STEP  2 not pushed · /setup-check', color: AMBER })
  expect(await command($)).toContain('git -C /srv/setup push')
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
  const { clock } = engine(on, { ...PINNED, record: { thedotmack: { source: {} } } })
  await start($, clock)
  expect(await band($)).toEqual({ text: '● OUT OF STEP  1 pinned plugin list off its version · /setup-check', color: AMBER })
  expect(await command($)).toBe(
    [
      'Out of step with `~/.repos/ai-setup`: 1 pinned plugin list off its version (thedotmack). To fix it, run in a shell:',
      '',
      '```sh',
      '# thedotmack is not on the version the setup pins yet: Claude Code fetches it again when a session starts',
      '# start a new Claude Code session, then run /reload-plugins in open ones',
      '```',
    ].join('\n'),
  )
})

test('a pinned list whose clone offers another version than the installed one needs an update', async ($, on) => {
  const { clock } = engine(on, { ...PINNED, offers: { thedotmack: [{ name: 'claude-mem', version: '17.3.1' }] } })
  await start($, clock)
  expect(await band($)).toEqual({ text: '● OUT OF STEP  1 pinned plugin list off its version · /setup-check', color: AMBER })
  expect(await command($)).toBe(
    [
      'Out of step with `~/.repos/ai-setup`: 1 pinned plugin list off its version (thedotmack). To fix it, run in a shell:',
      '',
      '```sh',
      '# put thedotmack back on the version the setup pins',
      'claude plugin marketplace update thedotmack',
      '# then run /reload-plugins in open sessions',
      '```',
    ].join('\n'),
  )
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
