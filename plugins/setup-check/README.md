# setup-check

A line above the prompt when this computer is out of step with your setup repo: the git clone that holds your shared Claude Code setup, which `git push` and `git pull` carry between your computers.

```
● OUT OF STEP  2 changes not committed · 1 not pushed · 3 behind · 1 plugin missing · /setup-check
```

| It says | When |
| --- | --- |
| **changes not committed** | Files in the repo changed on this computer and are not committed. |
| **not pushed** | Commits made here that your other computers cannot pull yet. |
| **behind** | Commits your other computers pushed that this one has not pulled. |
| **plugin missing** | A plugin that `settings.json` turns on is not installed on this computer. |
| **pinned plugin list off its version** | `settings.json` pins a plugin list to a version, and this computer has not got that version yet. |

It checks when a session starts and every 15 minutes. Nothing shows while this computer is in step, or where it has no setup repo. It also checks when a turn ends while something is off, so the line goes away once it is fixed. The check itself never commits, pulls, pushes or installs anything.

`/setup-check` checks again and has Claude fix what is off, in a turn that starts by itself: it reads the changes and commits them, pulls, pushes, and runs the repo's `setup.sh`. Typing the command is your OK for those steps. Claude leaves out of the commit, and tells you about, keys, values that hold only for this computer and another session's unfinished work. It ends by saying what it did and what is left for you, such as `/reload-plugins`. Your permission mode still applies to each step.

## Install

```
/plugin install setup-check --marketplace duysqubix/claude-mods
```

The repo's folder is `~/.repos/ai-setup` unless you set another under setup-check in `/config`.

## Good to know

- A check runs `git fetch`, `git status` and `git rev-list` in the repo, and reads `settings.json` and `plugins/installed_plugins.json` in `$CLAUDE_CONFIG_DIR`, or `~/.claude`. The fetch only updates what this computer knows of the remote.
- For each plugin list that `settings.json` pins with a `ref`, it also reads `plugins/known_marketplaces.json` and the list's clone, `plugins/marketplaces/<list>/.claude-plugin/marketplace.json`. A list that is not pinned is never reported. A list whose record is not on the pin waits for a new session, which only you can start; one whose clone offers another version than the installed plugin gets `claude plugin marketplace update <list>`.
- Offline, the fetch fails and the line leaves out the commits to pull, with no warning of its own.
- The fixes expect a `setup.sh` at the top of the repo that installs the plugins and the rest: `/setup-check` has Claude run it after a pull and when a plugin is missing.
- Where the repo's README or AGENTS.md says that `main` takes changes only through a pull request, Claude opens one instead of pushing.
