# heartbeat

A colored frame right above the prompt that says whether the session is still working. Its counter moves every second, so a frozen session shows itself: the seconds stop.

| Frame | When |
| --- | --- |
| **WORKING** (green) | Claude is running a tool, streaming a reply, or has shown a sign of life in the last 45 seconds. Also while helpers (subagents or teammates) run on after Claude stopped. |
| **WAITING** (green) | Claude stopped, but background jobs it started are still running. |
| **WAITING** (green) | Claude's last turn sent a message to another Claude session, and nothing else runs: "on a reply from ...". That session's reply starts Claude's next turn. After an hour without a reply the frame turns amber. |
| **QUIET** (amber) | Claude is running but nothing new has happened for 45 seconds. |
| **STOPPED** (amber) | Claude's last reply said it would carry on, but nothing is running. Type "continue". |
| **STUCK** (purple) | Nothing at all for 3 minutes while running, or a helper silent for 5 minutes in the middle of a turn. |
| **FAILED** (red) | The turn ended on an API error, the model refused, or a helper failed. It stays red until you write. |
| **YOUR TURN** (gray) | Claude finished, or is waiting on your answer to a question or plan. |

Nothing shows before the first turn. The frame only warns; it never types "continue" for you.

`/heartbeat` says what the frame says. `/heartbeat off` hides the frame in this and later sessions, and `/heartbeat on` brings it back.

## Install

```
/plugin install heartbeat --marketplace duysqubix/claude-mods
```

## Good to know

- To see every tool start and end, heartbeat hooks every tool call. Claude Code then keeps a slow web fetch or web search in the foreground instead of moving it to the background.
- While a permission prompt is open, Claude Code draws the prompt in the frame's place.
- The wait on another session shows that session's name. Claude answers a session at an address (`uds:….sock` on this computer, `bridge:…` elsewhere), and heartbeat takes the name from the last message that came from there. Until one has come in since the mod loaded, the frame says "another session".
- A message to one of Claude's own helpers or teammates is not a wait on another session: heartbeat tells them apart by the names and ids Claude Code lists for this session's agents.
- WAITING counts the background jobs Claude Code listed when Claude last stopped. A job that ends without waking Claude, such as one a helper started, stays counted until Claude's next turn; any message clears it. A teammate waiting for a message is not a job, nor is the watcher Claude Code keeps on each artifact page the session published, which waits for comments until the session ends.
