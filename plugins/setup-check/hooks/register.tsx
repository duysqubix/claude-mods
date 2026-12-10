import type { EngineInterface, Register, Timer } from 'claude-code'

// setup-check: a line above the prompt when this computer is out of step with the setup repo, the git clone that holds
// a person's shared Claude Code setup. It only warns: /setup-check names the commands that fix it, and the person runs
// them.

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

// What /setup-check says: what is off, then the commands that fix it, in the order to run them.
function advice(r: Report | null, repo: string) {
  if (!r) return `No setup repo at \`${repo}\`, so there is nothing to check. Its path is under setup-check in /config.`
  const off = offs(r)
  if (off.length === 0) {
    return r.behind === null
      ? `In step with \`${repo}\` as far as this computer knows: the remote could not be reached to look for commits to pull.`
      : `In step with \`${repo}\`: nothing to commit, push or pull, no plugin missing and no pinned plugin list off its version.`
  }
  const run = (args: string) => `git -C ${repo} ${args}`
  const fixes: string[] = []
  if (r.changes || r.ahead) {
    // With commits to pull too, the push waits for them: they go under this computer's commits first.
    const steps = [...(r.changes ? ['add -A', 'commit -m "..."'] : []), ...(r.behind ? ['pull --rebase'] : []), 'push']
    // Claude Code can write a computer's own values (a folder path) into shared settings: read the diff first.
    const say = r.changes ? `: read ${run('diff')} first, then put what you changed in place of ...` : ''
    fixes.push(`# send this computer's changes${say}\n${steps.map(run).join(' && ')}`)
  } else if (r.behind) fixes.push(`# take the changes from your other computers\n${run('pull --ff-only')}`)
  for (const { list, fix } of r.pinned) {
    fixes.push(
      fix === 'restart'
        ? `# ${list} is not on the version the setup pins yet: Claude Code fetches it again when a session starts\n# start a new Claude Code session, then run /reload-plugins in open ones`
        : `# put ${list} back on the version the setup pins\nclaude plugin marketplace update ${list}\n# then run /reload-plugins in open sessions`,
    )
  }
  if (r.behind || r.missing.length) fixes.push(`# install what the setup lists\nsh ${repo}/setup.sh`)
  const named = [...r.missing, ...r.pinned.map(p => p.list)]
  const names = named.length ? ` (${named.join(', ')})` : ''
  const offline = r.behind === null ? ' The remote could not be reached, so commits to pull are not counted.' : ''

  return `Out of step with \`${repo}\`: ${off.join(' · ')}${names}.${offline} To fix it, run in a shell:\n\n\`\`\`sh\n${fixes.join('\n')}\n\`\`\``
}

export const register: Register = (on, options) => {
  const repo = String(options.repo)

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'setup-check', description: 'Say what is out of step with your setup repo, and the commands that fix it' })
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

  on('command.run', { command: 'setup-check' }, async $ => ({ text: advice(await refresh($, repo), repo) }))
}
