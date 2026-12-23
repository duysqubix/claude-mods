import { expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import type { AgentInfo, On, TurnCompleteInput, TurnStepResult } from 'claude-code'

const BAND = {
  plugin: 'heartbeat',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 100, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const
const GREEN = '#3dcf6d'
const AMBER = '#f3b23c'
const PURPLE = '#b58cff'
const RED = '#ff5c61'
const GRAY = '#8e989f'
const END: TurnCompleteInput = { answer: '', durationMs: 0, isAborted: false, turnId: 't1', reason: 'answer' }
const STEP: TurnStepResult = { turnId: 't1', index: 0, answer: 'hi', toolUses: [], stopReason: 'end_turn', usage: null }

// A helper agent as the engine lists it; a test names only the fields it looks at.
const agent = (a: Pick<AgentInfo, 'id' | 'description' | 'status'> & Partial<AgentInfo>): AgentInfo => ({
  type: 'general-purpose',
  kind: 'local_agent',
  taskStatus: 'running',
  label: a.description,
  startTime: 0,
  cwd: '/',
  tokenCount: 0,
  tokenSamples: [],
  hasRow: true,
  ...a,
})

// Stands for the engine beneath the mod: a store in memory, the helpers in `agents`, tool calls that run until the test
// releases them, and a model step that streams one word.
const engine = (on: On, agents: AgentInfo[] = []) => {
  const store = new Map<string, unknown>()
  const releases: (() => void)[] = []
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('classic.Stop', () => ({}))
  on('classic.StopFailure', () => ({}))
  on('classic.PermissionRequest', () => ({}))
  on('command.register', () => ({ value: { command: 'heartbeat' } }))
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => ({ value: void store.set(e.key, e.value) }))
  on('agent.list', () => ({ value: agents }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('turn.step', async function* () {
    yield { kind: 'text', index: 0, text: 'hi' }

    return STEP
  })
  on('tool.call', () => new Promise(resolve => releases.push(() => resolve({ result: {} }))))

  return { store, release: () => releases.shift()?.() }
}

// What the frame says and its color; undefined when it shows nothing.
const frame = async ($: Engine) => {
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const text = (await ui.find({ type: 'Text' }))?.text
  const color = (await ui.find({ type: 'Box' }))?.props.borderColor
  await ui.unmount()

  return text === undefined ? undefined : { text, color }
}

const start = async ($: Engine, clock: MockClock) => {
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'compare the two pads', turnId: 't1' })
  await clock.advance(1_000)
}

// The main loop's turn ends with this answer, and the Stop event names the background jobs left running.
const stop = async ($: Engine, clock: MockClock, answer: string, background = 0) => {
  await $.turn.complete({ ...END, answer })
  await $.classic.Stop({
    stop_hook_active: false,
    last_assistant_message: answer,
    background_tasks: Array.from({ length: background }, (_, i) => ({ id: `b${i}`, type: 'shell', status: 'running', description: 'npm test' })),
  })
  await clock.advance(1_000)
}

// A turn of the main loop sends a message `to` someone, then ends with this answer and nothing left running.
const send = async ($: Engine, clock: MockClock, release: () => void, to: string, answer: string) => {
  await $.turn.start({ text: 'ask about the view', turnId: 't1' })
  const sent = $.tool.call({ tool: 'SendMessage', to, summary: 'ask about the GL view', message: 'Is the GL view live?' })
  await clock.advance(1_000)
  release()
  await sent
  await stop($, clock, answer)
}

test('nothing shows before the first turn', async ($, on) => {
  const clock = mock.clock(on)
  engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(5_000)
  expect(await frame($)).toBeUndefined()
})

test('a running turn turns quiet after 45 seconds of silence, stuck after 3 minutes, and a streamed word revives it', async ($, on) => {
  const clock = mock.clock(on)
  engine(on)
  await start($, clock)
  expect(await frame($)).toEqual({ text: '● WORKING  last sign of life 0s ago', color: GREEN })
  await clock.advance(44_000)
  expect((await frame($))?.color).toBe(GREEN)
  await clock.advance(1_000)
  expect(await frame($)).toEqual({ text: '● QUIET  nothing new for 45s · still running', color: AMBER })
  await clock.advance(135_000)
  expect(await frame($)).toEqual({ text: '● STUCK  nothing at all for 3m 00s · still running', color: PURPLE })
  // The counter is the proof of life: it moves every second.
  await clock.advance(1_000)
  expect((await frame($))?.text).toBe('● STUCK  nothing at all for 3m 01s · still running')

  for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'test', messageCount: 1 })) void _
  await clock.advance(1_000)
  expect(await frame($)).toEqual({ text: '● WORKING  last sign of life 0s ago', color: GREEN })
})

test('a running tool keeps the frame green however long it runs', async ($, on) => {
  const clock = mock.clock(on)
  const { release } = engine(on)
  await start($, clock)
  const call = $.tool.call({ tool: 'Bash', command: 'npm test' })
  await clock.advance(1_000)
  await clock.advance(600_000)
  expect(await frame($)).toEqual({ text: '● WORKING  Bash running 10m 00s', color: GREEN })
  release()
  await call
  await clock.advance(46_000)
  expect((await frame($))?.color).toBe(AMBER)
})

test('a permission dialog or a question to answer is the person’s turn, not a stall', async ($, on) => {
  const clock = mock.clock(on)
  const { release } = engine(on)
  await start($, clock)
  const call = $.tool.call({ tool: 'Bash', command: 'rm -rf build' })
  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'rm -rf build' } })
  await clock.advance(1_000)
  await clock.advance(300_000)
  expect(await frame($)).toEqual({ text: '● YOUR TURN  approve the Bash call · waiting 5m 00s', color: GRAY })
  release()
  await call

  const question = $.tool.call({ tool: 'AskUserQuestion', questions: [] })
  await clock.advance(1_000)
  await clock.advance(120_000)
  expect(await frame($)).toEqual({ text: '● YOUR TURN  answer the question · waiting 2m 00s', color: GRAY })
  release()
  await question
})

test('a helper’s permission dialog is the person’s turn until that helper’s call ends, with the main loop running or not', async ($, on) => {
  const clock = mock.clock(on)
  const { release } = engine(on, [agent({ id: 'a1', description: 'check the south pad', status: 'running' })])
  const ask = async (command: string) => {
    const call = $.tool.call({ tool: 'Bash', command, agentId: 'a1' })
    await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command }, agent_id: 'a1' })
    await clock.advance(1_000)
    return { call }
  }
  await start($, clock)

  const { call } = await ask('rm -rf build')
  await clock.advance(60_000)
  expect(await frame($)).toEqual({ text: '● YOUR TURN  approve the Bash call · waiting 1m 00s', color: GRAY })
  release()
  await call
  await clock.advance(1_000)
  expect(await frame($)).toEqual({ text: '● WORKING  last sign of life 0s ago', color: GREEN })

  // The main loop has stopped and the helper runs on, then asks.
  await stop($, clock, 'Started a helper on the south pad.')
  const { call: again } = await ask('rm -rf dist')
  expect(await frame($)).toEqual({ text: '● YOUR TURN  approve the Bash call · waiting 0s', color: GRAY })
  release()
  await again
  await clock.advance(1_000)
  expect((await frame($))?.text).toBe('● WORKING  1 helper working · you can type · last sign of life 0s ago')
})

test('a turn that ends on an error turns the frame red until the next turn', async ($, on) => {
  const clock = mock.clock(on)
  engine(on)
  await start($, clock)
  await $.classic.StopFailure({ error: 'overloaded', last_assistant_message: 'Let me check the logs.' })
  await $.turn.complete({ ...END, reason: 'error' })
  await clock.advance(1_000)
  await clock.advance(40_000)
  expect(await frame($)).toEqual({ text: '● FAILED  turn ended on an error (overloaded) 40s ago · nothing running', color: RED })

  await $.turn.start({ text: 'try again', turnId: 't2' })
  await clock.advance(1_000)
  expect((await frame($))?.color).toBe(GREEN)
})

test('a reply that promises more while nothing runs is amber; one that is done, or waits on the person, is gray', async ($, on) => {
  const clock = mock.clock(on)
  engine(on)
  const said = async (answer: string, background = 0) => {
    await $.turn.start({ text: 'go on', turnId: 't1' })
    await stop($, clock, answer, background)
    return frame($)
  }
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const amber = { text: '● STOPPED  said it would carry on, but nothing is running · 0s ago · type “continue”', color: AMBER }
  expect(await said('I’m going to grab these details, and I’ll be right back.')).toEqual(amber)
  expect(await said('Pulled both pads. Now let me check the logs:')).toEqual(amber)
  expect(await said('Next I will run the tests.')).toEqual(amber)

  const gray = { text: '● YOUR TURN  finished 0s ago · nothing running', color: GRAY }
  expect(await said('Done. Let me know if you want more.')).toEqual(gray)
  expect(await said('The library is live. Say go and I’ll start building it.')).toEqual(gray)
  expect(await said('Once you confirm, I’ll run the migration.')).toEqual(gray)

  // A promise with a background job still running is a wait, not a stall.
  expect(await said('I’ll check back when the tests finish.', 1)).toEqual({ text: '● WAITING  on 1 background job · you can type · 0s', color: GREEN })
})

test('a helper silent for 5 minutes turns the frame purple, and one that fails turns it red until the person writes', async ($, on) => {
  const clock = mock.clock(on)
  const agents = [agent({ id: 'a1', description: 'check the south pad', status: 'running' })]
  engine(on, agents)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(1_000)
  expect(await frame($)).toEqual({ text: '● WORKING  1 helper working · you can type · last sign of life 0s ago', color: GREEN })

  await clock.advance(300_000)
  expect(await frame($)).toEqual({ text: '● STUCK  helper “check the south pad” silent for 5m 00s', color: PURPLE })
  // The helper speaks again.
  await $.turn.start({ text: 'look', turnId: 'h1', agentId: 'a1' })
  await clock.advance(1_000)
  expect((await frame($))?.color).toBe(GREEN)

  agents.splice(0, 1, agent({ id: 'a1', description: 'check the south pad', status: 'failed' }))
  await clock.advance(1_000)
  expect(await frame($)).toEqual({ text: '● FAILED  helper “check the south pad” failed 0s ago', color: RED })
  await $.prompt.submit({ text: 'ok', wait: false, origin: { kind: 'composer' } })
  await clock.advance(1_000)
  expect(await frame($)).toBeUndefined()
})

test('a teammate is a helper while it works and nothing between turns, never a background job', async ($, on) => {
  const clock = mock.clock(on)
  const mate = (status: AgentInfo['status']) =>
    agent({ id: 'm1', description: 'fix the stage hold', status, kind: 'in_process_teammate', type: 'teammate', taskStatus: 'running' })
  const agents = [mate('idle')]
  engine(on, agents)
  await start($, clock)
  await $.turn.complete({ ...END, answer: 'Done.' })
  // Claude Code lists a teammate between turns as a running task, next to a real job.
  await $.classic.Stop({
    stop_hook_active: false,
    last_assistant_message: 'Done.',
    background_tasks: [
      { id: 't1', type: 'teammate', status: 'running', description: 'fix the stage hold' },
      { id: 'b1', type: 'shell', status: 'running', description: 'npm test' },
    ],
  })
  await clock.advance(1_000)
  expect(await frame($)).toEqual({ text: '● WAITING  on 1 background job · you can type · 0s', color: GREEN })

  // The next turn ends with the shell done and the teammate still between turns.
  await $.turn.start({ text: 'and now?', turnId: 't2' })
  await $.turn.complete({ ...END, answer: 'Done.' })
  await $.classic.Stop({
    stop_hook_active: false,
    last_assistant_message: 'Done.',
    background_tasks: [{ id: 't1', type: 'teammate', status: 'running', description: 'fix the stage hold' }],
  })
  await clock.advance(1_000)
  expect(await frame($)).toEqual({ text: '● YOUR TURN  finished 0s ago · nothing running', color: GRAY })

  agents.splice(0, 1, mate('running'))
  await clock.advance(1_000)
  expect(await frame($)).toEqual({ text: '● WORKING  1 helper working · you can type · last sign of life 0s ago', color: GREEN })

  // Held on a background job of its own, a quiet teammate waits; it is not stuck.
  agents.splice(0, 1, mate('waiting'))
  await clock.advance(300_000)
  expect(await frame($)).toEqual({ text: '● WORKING  1 helper working · you can type · last sign of life 5m 00s ago', color: GREEN })
})

test('the watcher on a published artifact page is never a background job; a monitor job beside it is', async ($, on) => {
  const clock = mock.clock(on)
  engine(on)
  await start($, clock)
  // Claude Code lists the watcher it keeps on a page the session published as a running monitor until the session ends.
  const watcher = { id: 'w1', type: 'monitor', status: 'running', description: 'live updates for artifact https://example.com/a/1 (auto-armed on publish)' }
  await $.turn.complete({ ...END, answer: 'Published the page.' })
  await $.classic.Stop({
    stop_hook_active: false,
    last_assistant_message: 'Published the page.',
    background_tasks: [watcher, { id: 'b1', type: 'monitor', status: 'running', description: 'CI result', command: 'gh run watch' }],
  })
  await clock.advance(1_000)
  expect(await frame($)).toEqual({ text: '● WAITING  on 1 background job · you can type · 0s', color: GREEN })

  // The next turn ends with the monitor done and the watcher still listed.
  await $.turn.start({ text: 'and now?', turnId: 't2' })
  await $.turn.complete({ ...END, answer: 'Done.' })
  await $.classic.Stop({ stop_hook_active: false, last_assistant_message: 'Done.', background_tasks: [watcher] })
  await clock.advance(1_000)
  expect(await frame($)).toEqual({ text: '● YOUR TURN  finished 0s ago · nothing running', color: GRAY })
})

test('a turn that ends after messaging another session waits on its reply, not STOPPED, and turns amber after an hour', async ($, on) => {
  const clock = mock.clock(on)
  const { release } = engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await send($, clock, release, 'DWH Agent Main', 'Asked DWH Agent Main about the view. I’ll continue when it replies.')
  expect(await frame($)).toEqual({ text: '● WAITING  on a reply from DWH Agent Main · you can type · 0s', color: GREEN })
  await clock.advance(292_000)
  expect((await frame($))?.text).toBe('● WAITING  on a reply from DWH Agent Main · you can type · 4m 52s')

  await clock.advance(3_307_000)
  expect((await frame($))?.color).toBe(GREEN)
  await clock.advance(1_000)
  expect(await frame($)).toEqual({ text: '● WAITING  no reply from DWH Agent Main in 1h 00m · you can type', color: AMBER })
})

test('the reply’s turn ends the wait, and a later turn that messages nobody is judged as before', async ($, on) => {
  const clock = mock.clock(on)
  const { release } = engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await send($, clock, release, 'DWH Agent Main [3f2a]', 'Sent. I’ll continue when it replies.')
  expect((await frame($))?.text).toBe('● WAITING  on a reply from DWH Agent Main · you can type · 0s')

  // Another session's message starts a turn of its own.
  await $.turn.start({ text: 'Another Claude session sent a message: the view is live.', turnId: 't2' })
  await clock.advance(1_000)
  expect(await frame($)).toEqual({ text: '● WORKING  last sign of life 0s ago', color: GREEN })
  await stop($, clock, 'The view is live. Next I will run the tests.')
  expect(await frame($)).toEqual({ text: '● STOPPED  said it would carry on, but nothing is running · 0s ago · type “continue”', color: AMBER })
})

test('a reply sent to another session’s address shows the name its last message gave, never the address', async ($, on) => {
  const clock = mock.clock(on)
  const { release } = engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  // Another session's message as Claude Code hands it over, in a turn of its own or into a running one.
  const hear = (from: string, name: string, turnId?: string) =>
    $.prompt.submit({
      text: `<cross-session-message from="${from}" from-name="${name}" from-mode="prompting">\nIs the GL view live?\n</cross-session-message>`,
      wait: false,
      origin: { kind: 'peer' },
      turnId,
    })
  const waitsOn = async (to: string) => {
    await send($, clock, release, to, 'Answered.')
    return (await frame($))?.text
  }
  const here = 'uds:/run/user/1000/cc-socks/4242.sock'
  const elsewhere = 'bridge:session_01AbCdEfGhIjKlMnOpQrStUv'
  expect(await waitsOn(here)).toBe('● WAITING  on a reply from another session · you can type · 0s')

  await hear(here, 'Release notes & email')
  await hear(elsewhere, 'DWH Agent Main', 't1')
  expect(await waitsOn(here)).toBe('● WAITING  on a reply from Release notes & email · you can type · 0s')
  expect(await waitsOn(elsewhere)).toBe('● WAITING  on a reply from DWH Agent Main · you can type · 0s')
  await clock.advance(3_600_000)
  expect((await frame($))?.text).toBe('● WAITING  no reply from DWH Agent Main in 1h 00m · you can type')

  // The other session was renamed since.
  await hear(here, 'Release email')
  expect(await waitsOn(here)).toBe('● WAITING  on a reply from Release email · you can type · 0s')
})

test('a message to a helper or teammate of this session is not a wait on another session', async ($, on) => {
  const clock = mock.clock(on)
  const { release } = engine(on, [
    agent({ id: 'a1', description: 'check the south pad', status: 'completed' }),
    agent({ id: 'm1', name: 'fixer', description: 'fix the stage hold', status: 'idle', kind: 'in_process_teammate', type: 'teammate' }),
  ])
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  for (const to of ['fixer', 'a1']) {
    await send($, clock, release, to, 'Asked for stage 3 too. I’ll continue when it replies.')
    expect(await frame($)).toEqual({ text: '● STOPPED  said it would carry on, but nothing is running · 0s ago · type “continue”', color: AMBER })
  }
})

test('/heartbeat off hides the frame for later sessions too, and /heartbeat on brings it back', async ($, on) => {
  const clock = mock.clock(on)
  const { store } = engine(on)
  await start($, clock)
  const run = async (args: string) =>
    (await $.command.run({ command: 'heartbeat', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })).text

  expect(await run('')).toBe('Heartbeat: working, last sign of life 0s ago.')
  expect(await run('off')).toBe('Heartbeat is off. /heartbeat on brings the frame back.')
  expect(store.get('off')).toBe(true)
  expect(await frame($)).toBeUndefined()

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'again', turnId: 't2' })
  await clock.advance(1_000)
  expect(await frame($)).toBeUndefined()
  expect(await run('on')).toBe('Heartbeat is on.')
  expect((await frame($))?.color).toBe(GREEN)
})
