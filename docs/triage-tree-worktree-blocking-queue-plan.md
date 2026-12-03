# Per-Project & Per-Worktree Blocking Queue

**Issue:** `epa3veh1` — *Per project and per worktree blocking queue for implementations*

## 1. Goals & Scope

- **Per-checkout mutual exclusion:** Allow only one active write lock per git checkout (worktree or project repo). Separate worktrees and separate repos run in parallel.
- **Blocking FIFO queue in TriageTree:** When a checkout is locked, hold incoming dispatch requests (`implement`, `continue`, `assess`, `plan`, `review`) in a TriageTree queue and dispatch the next item when the lock releases.
- **Dirty-repo gate & explicit agent protocol:** Check `git status` before dispatch and before release. Assignment prompts instruct agents to take the lock, commit cleanly when done, and release the lock.