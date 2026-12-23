import type { AgentInfo, EngineInterface, Register, Timer } from 'claude-code'

// heartbeat: a colored frame right above the prompt that says whether the session is working, quiet, stuck, failed or
// waiting on you. Its counter ticks every second, so a frozen session shows itself: a frame whose seconds stop.

// How long a running session may go without a sign of life before the frame turns amber, then purple, how long a
// helper may go silent before it counts as stuck, and how long another session may take to reply before the wait on it
// turns amber.
// ponytail: fixed limits; tune them after a week of use, and make them /heartbeat settings if they need to vary.
const QUIET_MS = 45_000
const STUCK_MS = 180_000
const HELPER_STUCK_MS = 300_000
const REPLY_MS = 3_600_000
// Tuned for a dark terminal.
const COLORS = { green: '#3dcf6d', amber: '#f3b23c', purple: '#b58cff', red: '#ff5c61', gray: '#8e989f' } as const
// Tools that wait on the person, not on the model.
const ASKS_YOU: Record<string, string> = { AskUserQuestion: 'answer the question', ExitPlanMode: 'approve the plan' }

// A reply that ends by promising more work: "I'll be right back", "Now let me check the logs".
const PROMISE =
  /\b(?:be right back|brb|one moment|give me a (?:moment|minute|sec)|hang tight|stand by|bear with me|working on (?:it|that)|(?:i(?:'|’)ll|i will|i(?:'|’)m going to|i am going to|let me)\s+(?:now\s+|go\s+|quickly\s+|then\s+|just\s+)?(?:grab|check|look|pull|fetch|run|dig|get|see|find|search|investigate|verify|try|start|continue|keep|kick|proceed|report|circle|come back|read|open|test|build|fix|write|update|go))\b/i
// ...unless the sentence waits on the person: "say go and I'll start", "once you confirm, I'll run it".
const WAITS = /\b(?:once|when|if|after|until) you\b|\b(?:say|tell me|confirm|reply|answer|pick|choose)\b/i
// The header of another session's message: the address a reply goes to, and that session's name.
const PEER = /<cross-session-message from="([^"]+)" from-name="([^"]+)"/g

type Look = { color: keyof typeof COLORS; word: string; text: string }
type Ended = { reason: string; at: number; text: string; error?: string }

// One session's facts. A reload starts them over, and a /clear resets them. Times stay 0 until the next tick fills
// them, so no hook waits on the clock.
let isRunning = false // the main loop's turn runs
let last = 0 // the last sign of life anywhere: a streamed piece, a tool starting or ending, a turn starting or ending
let isFresh = false // a sign of life since the last tick
const tools = new Map<string, { name: string; agentId?: string; at: number }>() // running tool calls, by call id
const seen = new Map<string, number>() // each helper's last sign of life
const freshHelpers = new Set<string>()
let agents: AgentInfo[] = [] // every subagent and teammate of this session, as of the last tick
let helpers: AgentInfo[] = [] // running or waiting helpers, as of the last tick
let failed: { agent: AgentInfo; at: number } | null = null // a helper that failed since the person last wrote
const known = new Set<string>() // failed helpers already shown
let ended: Ended | null = null // how the main loop's last turn ended
let background = 0 // background jobs still running when the main loop last stopped
let sentTo: string | undefined // whom the main loop's turn last sent a message to, without SendMessage's " [ref]"
let asking: { tool: string; agentId?: string; at: number } | null = null // a permission dialog waiting on the person
// Other sessions' names, by the address their messages came from. An address keeps its name through a /clear.
// shortcut: a reload or a restart forgets them, so a message sent before that session writes again waits on "another
// session"; keep them in $.state if that shows up often.
const peers = new Map<string, string>()
let isOff = false
let wasShown = false
let ticker: Timer | null = null

function reset() {
  isRunning = false
  last = 0
  isFresh = false
  tools.clear()
  seen.clear()
  freshHelpers.clear()
  agents = []
  helpers = []
  failed = null
  ended = null
  background = 0
  sentTo = undefined
  asking = null
}

// A sign of life from the main loop, or from a helper's loop.
function alive(agentId?: string) {
  isFresh = true
  if (agentId !== undefined) freshHelpers.add(agentId)
}

// 59s, 3m 05s, 1h 02m.
function span(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`

  return `${Math.floor(s / 3600)}h ${String(Math.floor(s / 60) % 60).padStart(2, '0')}m`
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const clip = (s: string) => (s.length > 40 ? `${s.slice(0, 39)}…` : s)
const named = (a: AgentInfo) => `helper “${clip(a.description)}”`
// Another session as the person knows it: its name, never its address (uds:….sock on this computer, bridge:… elsewhere).
const titled = (to: string) => clip(peers.get(to) ?? to.replace(/^(?:uds|bridge):.*/, 'another session'))

// Whether a reply ends by promising more work. Only its last two sentences count, and not one that waits on the person.
function promises(text: string) {
  const end = text.trim()
  if (end.endsWith(':')) return true

  return end
    .split(/[.!?]+\s+/)
    .slice(-2)
    .some(s => PROMISE.test(s) && !WAITS.test(s))
}

// What the frame says now, or null for nothing (a new session before its first turn).
function look(now: number): Look | null {
  // How long since `at`; a time the next tick has not stamped yet (0) is now.
  const since = (at: number | undefined) => now - (at || now)
  const isBusy = (id: string) => [...tools.values()].some(t => t.agentId === id)
  // Only a helper mid-turn can stall; one `waiting` is held on a job of its own and may rightly be silent.
  const stuck = helpers.find(a => a.status === 'running' && !isBusy(a.id) && since(seen.get(a.id)) >= HELPER_STUCK_MS)
  const stuckLook = (a: AgentInfo): Look => ({ color: 'purple', word: 'STUCK', text: `${named(a)} silent for ${span(since(seen.get(a.id)))}` })
  const tool = [...tools.values()].filter(t => t.name !== 'Agent').sort((a, b) => since(b.at) - since(a.at))[0]
  const waiting = tool && ASKS_YOU[tool.name]

  // A helper may ask while the main loop rests.
  if (asking) return { color: 'gray', word: 'YOUR TURN', text: `approve the ${asking.tool} call · waiting ${span(since(asking.at))}` }
  if (isRunning) {
    if (tool && waiting) return { color: 'gray', word: 'YOUR TURN', text: `${waiting} · waiting ${span(since(tool.at))}` }
    if (stuck) return stuckLook(stuck)
    if (tool) {
      const helper = helpers.find(a => a.id === tool.agentId)

      return { color: 'green', word: 'WORKING', text: `${tool.name} running ${span(since(tool.at))}${helper ? ` in ${named(helper)}` : ''}` }
    }
    const quiet = since(last)
    if (quiet < QUIET_MS) return { color: 'green', word: 'WORKING', text: `last sign of life ${span(quiet)} ago` }
    if (quiet < STUCK_MS) return { color: 'amber', word: 'QUIET', text: `nothing new for ${span(quiet)} · still running` }

    return { color: 'purple', word: 'STUCK', text: `nothing at all for ${span(quiet)} · still running` }
  }
  if (ended?.reason === 'error') {
    const why = ended.error ? ` (${ended.error.replaceAll('_', ' ')})` : ''

    return { color: 'red', word: 'FAILED', text: `turn ended on an error${why} ${span(since(ended.at))} ago · nothing running` }
  }
  if (ended?.reason === 'refusal') return { color: 'red', word: 'FAILED', text: `the model refused and stopped ${span(since(ended.at))} ago` }
  if (failed) return { color: 'red', word: 'FAILED', text: `${named(failed.agent)} failed ${span(since(failed.at))} ago` }
  if (stuck) return stuckLook(stuck)
  if (helpers.length > 0) {
    const quietest = Math.min(...helpers.map(a => since(seen.get(a.id))))

    return { color: 'green', word: 'WORKING', text: `${count(helpers.length, 'helper')} working · you can type · last sign of life ${span(quietest)} ago` }
  }
  if (!ended) return null
  if (background > 0) return { color: 'green', word: 'WAITING', text: `on ${count(background, 'background job')} · you can type · ${span(since(ended.at))}` }
  // The turn messaged another Claude session, whose reply starts the next turn. A name or id one of this session's own
  // agents carries is a helper or teammate, not another session, and the frame reads as it did before.
  const peer = sentTo && !agents.some(a => sentTo === a.id || sentTo === a.name || sentTo === a.teammateId) ? titled(sentTo) : null
  if (ended.reason === 'answer' && peer) {
    const wait = since(ended.at)
    if (wait < REPLY_MS) return { color: 'green', word: 'WAITING', text: `on a reply from ${peer} · you can type · ${span(wait)}` }

    return { color: 'amber', word: 'WAITING', text: `no reply from ${peer} in ${span(wait)} · you can type` }
  }
  if (ended.reason === 'answer' && promises(ended.text)) {
    return { color: 'amber', word: 'STOPPED', text: `said it would carry on, but nothing is running · ${span(since(ended.at))} ago · type “continue”` }
  }
  const verb = ended.reason === 'aborted' ? 'interrupted' : 'finished'

  return { color: 'gray', word: 'YOUR TURN', text: `${verb} ${span(since(ended.at))} ago · nothing running` }
}

// Once a second: stamps what happened since, reads the helpers, and redraws the frame while it shows.
async function tick($: EngineInterface) {
  const now = await $.clock.now()
  if (isFresh) last = now
  isFresh = false
  for (const id of freshHelpers) seen.set(id, now)
  freshHelpers.clear()
  for (const t of tools.values()) t.at ||= now
  if (asking) asking.at ||= now
  if (ended) ended.at ||= now
  const list = await $.agent.list().catch(() => [])
  agents = list
  // Subagents and teammates alike; a teammate between turns is idle, so it drops out until a message wakes it.
  helpers = list.filter(a => !a.spawnedBy && (a.status === 'running' || a.status === 'waiting'))
  for (const a of helpers) if (!seen.has(a.id)) seen.set(a.id, now)
  const fell = failed ? undefined : list.find(a => a.status === 'failed' && seen.has(a.id) && !known.has(a.id))
  if (fell) failed = { agent: fell, at: now }
  const isShown = !isOff && look(now) !== null
  if (isShown || wasShown) $.ui.invalidate('ui.render')
  wasShown = isShown
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    reset()
    isOff = (await $.store.get('off')) === true
    await $.command.register({
      name: 'heartbeat',
      description: 'Show what the heartbeat frame says, or turn the frame off or on',
      argumentHint: '[off | on]',
    })
    ticker ??= $.clock.every(1000, () => void tick($))

    return next(e)
  })

  on('session.end', async ($, e, next) => {
    reset()

    return next(e)
  })

  // The person wrote: an earlier failure has been seen. Another session's message comes this way too, in a turn of its
  // own or into a running one.
  on('prompt.submit', async ($, e, next) => {
    for (const [, from = '', name = ''] of e.text.matchAll(PEER)) peers.set(from, name)
    if (failed) known.add(failed.agent.id)
    failed = null

    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    alive(e.agentId)
    if (e.agentId === undefined) {
      isRunning = true
      ended = null
      background = 0
      sentTo = undefined
      asking = null
    }

    return next(e)
  })

  // Every streamed piece is a sign of life; each passes on untouched.
  on('turn.step', async function* ($, e, next) {
    for await (const chunk of next(e)) {
      alive(e.agentId)
      yield chunk
    }
  })

  // A running tool is alive however long it runs; a permission dialog for it waits on the person.
  // ponytail: hooking every tool keeps a slow WebFetch or WebSearch in the foreground; watch those two through
  // classic.PreToolUse and PostToolUse instead if that ever matters.
  on('tool.call', async ($, e, next) => {
    tools.set(e.tool_use_id, { name: e.tool, agentId: e.agentId, at: 0 })
    alive(e.agentId)
    try {
      const done = await next(e)
      // The main loop sent a message, and it went out (see look for whom it went to).
      if (e.tool === 'SendMessage' && e.agentId === undefined && typeof e.to === 'string' && done.deny === undefined && !done.isError) {
        sentTo = e.to.replace(/ \[[^\]]*\]$/, '')
      }

      return done
    } finally {
      tools.delete(e.tool_use_id)
      // The dialog closed with its loop's call.
      if (asking?.agentId === e.agentId) asking = null
      alive(e.agentId)
    }
  })

  on('classic.PermissionRequest', async ($, e, next) => {
    asking = { tool: e.tool_name, agentId: e.agent_id, at: 0 }

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    alive(e.agentId)
    if (e.agentId === undefined) {
      isRunning = false
      asking = null
      // A turn that died on an API error may have heard StopFailure first, which named the error.
      ended = { reason: e.reason, at: 0, text: e.answer, error: e.reason === 'error' ? ended?.error : undefined }
    }

    return next(e)
  })

  // The main loop stopped: what still runs in the background, the jobs it left. Claude Code lists a teammate there as
  // running even between turns, idle until a message wakes it, so a teammate counts as a helper (see tick), not a job.
  // It also lists, until the session ends, the watcher it keeps on each artifact page the session published: a running
  // monitor that waits for comments and never ends by itself, so a watcher is no job either.
  // ponytail: a job that ends without waking the session leaves the count stale until the next turn.
  // ponytail: a watcher is known by Claude Code's own wording of it; should that change, watchers count again.
  on('classic.Stop', async ($, e, next) => {
    background = (e.background_tasks ?? []).filter(t => t.type !== 'teammate' && !t.description.startsWith('live updates for artifact ')).length

    return next(e)
  })

  on('classic.StopFailure', async ($, e, next) => {
    isRunning = false
    ended = { reason: 'error', at: ended?.at ?? 0, text: e.last_assistant_message ?? ended?.text ?? '', error: e.error }

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (isOff || e.props.hasSurvey) return next(e)
    const shown = look(await $.clock.now())
    if (!shown) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const color = COLORS[shown.color]

    return (
      <Box borderStyle="bold" borderColor={color} paddingX={1}>
        <Text wrap="truncate">
          <Text bold color={color}>
            ● {shown.word}
          </Text>
          {`  ${shown.text}`}
        </Text>
      </Box>
    )
  })

  on('command.run', { command: 'heartbeat' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'off' || arg === 'on') {
      isOff = arg === 'off'
      await $.store.set('off', isOff)
      $.ui.invalidate('ui.render')

      return { text: isOff ? 'Heartbeat is off. /heartbeat on brings the frame back.' : 'Heartbeat is on.' }
    }
    if (arg) return { text: '/heartbeat says what the frame says; /heartbeat off hides the frame; /heartbeat on brings it back.' }
    if (isOff) return { text: 'Heartbeat is off. /heartbeat on brings the frame back.' }
    const shown = look(await $.clock.now())

    return { text: shown ? `Heartbeat: ${shown.word.toLowerCase()}, ${shown.text}.` : 'Heartbeat: nothing to show until the first turn.' }
  })
}
