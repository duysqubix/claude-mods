import type { EngineInterface, Register, Timer } from 'claude-code'

// setup-check: a line above the prompt when this computer is out of step with the setup repo, the git clone that holds
// a person's shared Claude Code setup. The mod itself only checks: /setup-check has Claude fix what is off, in a turn.

const EVERY_MS = 15 * 60_000
const AMBER = '#f3b23c' // heartbeat's amber, tuned for a dark terminal
// No password prompt over the session's terminal, and no lock a git command of the person's could trip on.
// ponytail: an ssh key with a passphrase and no agent may still ask; set GIT_SSH_COMMAND="ssh -o BatchMode=yes" here if one does.
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }

type Report = {
  changes: number // files changed and not committed
  ahead: number // commits not pushed
  behind: number | null // commits to pull; null when the fetch failed, as offline
  missing: string[] // plugins settings.json turns on that are not installed
  pinned: { list: string; fix: 'restart' | 'update' }[] // plugin lists settings.json pins to a version that this computer is off
}

let report: Report | null = null // null: no setup repo on this computer, or not checked yet
let ticker: Timer | null = null

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

// What is off, in a few words each; none when in step.
function offs(r: Report) {
  const out: string[] = []
  if (r.changes) out.push(`${plural(r.changes, 'change')} not committed`)
  if (r.ahead) out.push(`${r.ahead} not pushed`)
  if (r.behind) out.push(`${r.behind} behind`)
  if (r.missing.length) out.push(`${plural(r.missing.length, 'plugin')} missing`)
  if (r.pinned.length) out.push(`${plural(r.pinned.length, 'pinned plugin list')} off its version`)

  return out
}

// git in the repo; null when it could not start or ran past 20 seconds.
const git = ($: EngineInterface, dir: string, ...args: string[]) =>
  $.process.run(['git', '-C', dir, ...args], { timeoutMs: 20_000, env: GIT_ENV }).catch(() => null)

// A JSON file's value; {} when it is missing or not JSON.
const json = ($: EngineInterface, path: string) => $.fs.read(path).then(JSON.parse).catch(() => ({}))

// Fetches, then reads the repo and the plugin lists; null when the repo's folder is missing.
async function check($: EngineInterface, repo: string): Promise<Report | null> {
  const home = (await $.env.get('HOME')) ?? ''
  const dir = repo.replace(/^~(?=\/|$)/, home)
  if (!dir || !(await $.fs.exists(dir).catch(() => false))) return null
  const fetched = await git($, dir, 'fetch', '--quiet')
  const status = await git($, dir, 'status', '--porcelain')
  const counts = await git($, dir, 'rev-list', '--left-right', '--count', 'HEAD...@{u}')
  // No upstream or no commit yet: nothing to count.
  const [ahead = 0, behind = 0] = counts?.exitCode === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : []
  const config = (await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${home}/.claude`
  const settings = await json($, `${config}/settings.json`)
  const enabled = settings.enabledPlugins ?? {}
  const installed = (await json($, `${config}/plugins/installed_plugins.json`)).plugins ?? {}
  const known = await json($, `${config}/plugins/known_marketplaces.json`)
  // A list is pinned when settings.json gives its source a ref. Unpinned lists move on their own: setup.sh updates them.
  const pinned: Report['pinned'] = []
  for (const [list, declared] of Object.entries<any>(settings.extraKnownMarketplaces ?? {})) {
    const ref = declared?.source?.ref
    if (typeof ref !== 'string' || !ref) continue
    // Claude Code fetches a list again when its settings source changed, as a session starts.
    if (known[list]?.source?.ref !== ref) {
      pinned.push({ list, fix: 'restart' })
      continue
    }
    const offers = (await json($, `${config}/plugins/marketplaces/${list}/.claude-plugin/marketplace.json`)).plugins ?? []
    const stale = offers.some((o: any) => {
      const have = installed[`${o.name}@${list}`]
      return enabled[`${o.name}@${list}`] === true && have?.length && !have.some((i: any) => i.version === o.version)
    })
    if (stale) pinned.push({ list, fix: 'update' })
  }

  return {
    changes: status?.exitCode === 0 ? status.stdout.split('\n').filter(Boolean).length : 0,
    ahead,
    behind: fetched?.exitCode === 0 ? behind : null,
    missing: Object.keys(enabled).filter(name => enabled[name] === true && !(name in installed)),
    pinned,
  }
}

// Checks again and redraws the band.
async function refresh($: EngineInterface, repo: string) {
  report = await check($, repo)
  $.ui.invalidate('ui.render')

  return report
}

// What /setup-check shows the person.
function summary(r: Report | null, repo: string) {
  if (!r) return `No setup repo at \`${repo}\`, so there is nothing to check. Its path is under setup-check in /config.`
  const off = offs(r)
  if (off.length === 0) {
    return r.behind === null
      ? `In step with \`${repo}\` as far as this computer knows: the remote could not be reached to look for commits to pull.`
      : `In step with \`${repo}\`: nothing to commit, push or pull, no plugin missing and no pinned plugin list off its version.`
  }
  const named = [...r.missing, ...r.pinned.map(p => p.list)]
  const names = named.length ? ` (${named.join(', ')})` : ''
  const offline = r.behind === null ? ' The remote could not be reached, so commits to pull are not counted.' : ''

  return `Out of step with \`${repo}\`: ${off.join(' · ')}${names}.${offline}`
}

// What Claude is asked to do about it: the steps that apply, in the order to take them.
function task(r: Report, repo: string) {
  const run = (args: string) => `\`git -C ${repo} ${args}\``
  const steps: string[] = []
  if (r.changes) {
    // Claude Code can write a computer's own values (a folder path) into shared settings.
    steps.push(
      `Read ${run('status')} and ${run('diff')}, new files too. Commit what every computer should have, with a message that says what changed. Leave out, and tell me about, anything that looks like a key or password, holds only for this computer (such as a folder path), or looks like another session's unfinished work.`,
    )
  }
  if (r.behind) {
    steps.push(
      r.changes || r.ahead
        ? `Take the commits from my other computers under this one's: ${run('pull --rebase --autostash')}. If a conflict has no clear answer, run ${run('rebase --abort')} and ask me.`
        : `Take the commits from my other computers: ${run('pull --ff-only')}.`,
    )
  }
  if (r.changes || r.ahead) steps.push(`Send this computer's commits: ${run('push')}, or a pull request where the repo's README or AGENTS.md asks for one. Never force-push.`)
  for (const { list, fix } of r.pinned) {
    steps.push(
      fix === 'restart'
        ? `${list} is not on the version the setup pins yet. Claude Code fetches it again when a session starts, so tell me to start a new session, then run /reload-plugins in open ones.`
        : `Put ${list} back on the version the setup pins: \`claude plugin marketplace update ${list}\`.`,
    )
  }
  if (r.behind || r.missing.length) steps.push(`Install what the setup lists: \`sh ${repo}/setup.sh\`. It can take minutes, so run it in the background and read its output when it ends.`)
  steps.push(`Check with ${run('status -sb')}, then tell me in a few lines what you committed, pulled and installed, and what is left for me, such as /reload-plugins in open sessions.`)

  return [
    summary(r, repo),
    '',
    'I typed /setup-check so that you fix this: that is my OK to commit, pull, push and install in this repo. Do the steps yourself, now, and do not hand me the commands:',
    '',
    ...steps.map((step, i) => `${i + 1}. ${step}`),
  ].join('\n')
}

// Sends Claude the task as a turn of its own; a toast says why when it does not enter.
async function ask($: EngineInterface, text: string) {
  const send = async (consent?: string) => {
    const { drop } = await $.prompt.submit({ text, consent })
    if (drop !== undefined) $.ui.toast(`Claude was not asked to fix the setup: ${drop}`)
  }
  // Typed at this computer, the command backs the consent and the turn counts as the person's own. From elsewhere (a
  // phone, claude -p) the engine takes no prompt while the command still runs: send it once the command has ended.
  await send('Typed /setup-check').catch(() => {
    $.clock.after(0, () => void send().catch(e => $.ui.toast(`Claude was not asked to fix the setup: ${e.message}`)))
  })
}

export const register: Register = (on, options) => {
  const repo = String(options.repo)

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'setup-check', description: 'Have Claude fix what is out of step with your setup repo: commit, pull, push and install' })
    const started = await next(e)
    // Once the session has started, never holding it up: a fetch can take seconds.
    void refresh($, repo)
    ticker ??= $.clock.every(EVERY_MS, () => void refresh($, repo))

    return started
  })

  on('ui.render', { component: 'AbovePrompt' }, ($, e, next) => {
    const off = report ? offs(report) : []
    if (e.props.hasSurvey || off.length === 0) return next(e)
    const { Text } = $.ui.resolve(e)

    return (
      <Text wrap="truncate" color={AMBER}>
        <Text bold>● OUT OF STEP</Text>
        {`  ${[...off, '/setup-check'].join(' · ')}`}
      </Text>
    )
  })

  // A turn may have fixed what is off: the band should not wait for the next timed check to say so.
  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId === undefined && report && offs(report).length) void refresh($, repo)

    return done
  })

  on('command.run', { command: 'setup-check' }, async $ => {
    const r = await refresh($, repo)
    if (r && offs(r).length) await ask($, task(r, repo))

    return { text: summary(r, repo) }
  })
}
