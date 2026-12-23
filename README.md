# Orchestrator for OpenCode V2

A supervisor model watches your session and steps in when the main model starts going wrong: looping on a failed approach, ignoring errors, claiming success without evidence, drifting from what you asked, or heading toward something destructive. It runs in the background on its own model pick (ideally a different provider login), and everything it is doing is visible on a live badge bar above the composer.

![ORC plugin in action — Orchestrator report dialog and live ORC ON badge bar](orc_ss.png)

## Install in 30 seconds

Tell your AI:

> "Install the ORC plugin from https://github.com/Nodoubvt/opencode-orc"

That's it. It clones the plugin into your OpenCode plugins folder. Then:

1. Restart OpenCode.
2. Run `/orcmodel` to pick your supervisor model (keep it cheap and fast, ideally on its own login).
3. ORC is on by default. `/orcoff` unloads it, `/orcon` reloads it from source.

Doing it by hand instead? `git clone https://github.com/Nodoubvt/opencode-orc` into your OpenCode `plugins` folder (`~/.config/opencode/plugins/orchestrator` — on Windows `C:\Users\<you>\.config\opencode\plugins\orchestrator`). Needs OpenCode V2.

## Commands

- `/orcon` — unload and reload the plugin from current source (code changes take effect immediately)
- `/orcoff` — completely unload the plugin (listeners, badge, commands, state)
- `/orcmodel [provider/model]` - pick the supervisor model; no argument opens the model picker
- `/orcflush [all]` - flush ORC memory: clears review history, steer caps + dedupe, evaluation timers and live badge counters. Add `all` to also reset the project memory files `.orcAgents.md` and `.orchistory` back to their bundled templates. Stored config (model, per-session `enabled` map, license) is kept.
- `/orccheck` - review this session right now
- `/orcreport` — full status report (STATUS / HAPPENED / ISSUES / NEXT), posted to the chat immediately — bypasses every throttle
- `/orcevalreport` — detailed worker evaluation: `SCORE: n` plus a `BREAKDOWN:` of every rubric category, then WHY (evidence), PRAISE and DISCOURSE (constructive critique); posted to the chat as an ORC notice **and** opened in the private replyable ORC pane (replies there stay private). In spectate mode it is shown privately to you (modal + `~/.orcEvalReport.html`) and never injected into the chat
- `/showscore` (aliases `/orcscores`, `/orcshowscore`) — posts the shared running-average-per-model sheet to chat, opens a modal, **and** opens a full HTML table at `~/.orcScores.html`; chat rows are `1. [91] Hy4 flash ( time logged: 3hr 43min )` — no timestamps
- `/orcshowcata` — lists all 35 rubric categories and the current model's latest report card: a compact line in chat plus a **full HTML page opened in your browser** (`~/.orcShowCata.html`), so no rows are clipped by the TUI dialog height; ratings are color-coded **red (lowest) → blue (highest)** with a legend
- `/orchelp` — full command help in chat and in a browser page (`~/.orcHelp.html`) instead of a cut-off modal
- `/scorereset` — **user-only** slash command: clears the shared score sheet and `~/.orcScores.md` immediately; the worker AI has no tool or RPC access to this
- `/orcmsg <msg>` (alias `/om`) — send a message directly to the supervisor; its reply opens in a replyable popup so you can keep talking from the same modal (Esc or empty submit closes). Never injected into the Worker's transcript
- `/orcchat` — open a private back-and-forth chat modal with the supervisor; each reply shows above the input, history is kept for the chat session, and nothing enters the transcript
- `/orcstatus` — quick summary of the current state (includes `SPECTATE ON` when active)
- `/orcspectate` — **enter spectate mode:** ORC becomes a silent observer and only runs evaluation reports/scores plus the TODO list. No reviews, corrections, steers, status reports, private chat, code advice, or any messages to the AI (all `[ORC]` chat notes are suppressed). The badge switches to a yellow `◉ ORC SPECTATE ON · eval + TODO only` banner
- `/orcspectateoff` — exit spectate mode and restore normal supervision (reviews, corrections, reports, chat)
- `/orctodoon` — ORC takes sole control of TODOs: the built-in `todowrite` tool is removed and ORC's own list is shown in the right pane
- `/orctodooff` — restore the built-in todo tool and hide ORC's list
- `/regorc [token]` — enter your access token (removes the support nag); pass it inline (`/regorc xxx-xxx-xxx`) or run bare `/regorc` and paste it into the prompt
- `/orchelp` — command list inside OpenCode

The supervisor model persists across reloads. Supervision is ON by default for every top-level session (including new ones); a session is skipped only if its key in the stored `enabled` map is explicitly `false`. While ORC is unloaded the badge disappears.

**Project-scoped:** OpenCode's shared background server broadcasts session events for every project, so each ORC instance only reviews and reads memory for sessions whose location matches its own TUI window's project directory. Sessions belonging to other projects are ignored — run one OpenCode window per project and each gets its own supervisor with its own `.orcAgents.md` / `.orchistory`.

## Spectate mode

`/orcspectate` puts ORC into **spectate mode** — a silent observer that stays out of the way:

- **No talking to the AI:** `note()` is hard-blocked in spectate mode, so no `[ORC]:` chat notes are ever injected into the session — no corrections, steers, stop/interrupt requests, status reports, or score chat lines. `/orcmsg`, `/orcchat`, `/orccheck` and `/orcreport` refuse with a warning toast while spectating, and any review already in flight is discarded before it can post.
- **No code / AI advice:** ORC does not review turns, does not steer the worker, and its prompt rules forbid code or next-step suggestions.
- **Still active:** periodic evaluation scores (every 15 min of active work) and `/orcevalreport` still run and update the shared sheet; `/orcevalreport` shows the report only to you (modal + `~/.orcEvalReport.html`), never in the chat or an AI chat pane. The TODO list (`orctodo`, `orcaddtodo`, `orccheckofftodo`, right-sidebar list) keeps working normally.
- **Visible:** while active, the badge shows a yellow `◉ ORC SPECTATE ON · eval + TODO only` banner and a `◉ SPECTATE — silent observer` line instead of the rev/steer counters; `/orcstatus` also reports `SPECTATE ON`.
- **Exit:** `/orcspectateoff` restores normal supervision. The setting persists in the stored config.

## Private chat with ORC

Talk to your supervisor directly without touching the Worker's transcript:

- **`/om <msg>`** or **`/orcmsg <msg>`** — sends your message and opens ORC's reply in a popup. The reply sits above the input box, so you can type a follow-up right there without closing it. **Enter** sends; **Esc** or an empty submit closes the chat.
- **`/orcchat`** — opens the same private chat modal with no first message needed.

Each turn keeps the recent private chat history in the supervisor's prompt for context. The chat lives only in the dialog — ORC's replies are never injected into the session transcript. While ORC is thinking the prompt briefly closes and reopens with the latest reply.

## ORC owns the TODO list

ORC is the **only** one in charge of TODOs. Each session window gets its **own** list, appended to the normal right sidebar without replacing or reordering anything. Completed tasks live in a collapsible **`▸ Completed (N)`** section at the front of the list — **collapsed by default**, the toggle sits inline on the header row (`⚑ ORC TODO done/total  ▸ Completed (N)`; narrow sidebars shorten it to `▸ N done` so it never wraps mid-label), click it to unfold/fold; when unfolded they show most recently completed first. Open tasks always stay visible below in creation order. Open items show `[ ]` and completed items show `[●]` with dimmed text. Rows are compact: the **full task text wraps** instead of being clipped, with ` · added 49s` (or `completed …`) inline and the red `[x]` at the end of the row — no separate timestamp or divider lines. When the list outgrows 16 rows it scrolls inside its own box and **auto-follows the active task** (the first open item), while manual wheel scrolling still works. The active (first open) task gets a lightweight white/grey trace line that sweeps along its text, refreshed every 100 ms (`TRACE_TICK_MS` in `orchestrator.impl.tsx` — change to 10 ms if you want it faster). ORC mode is ON by default and persists across plugin/location reloads; a full service restart has not been separately tested.

- **Authority order: USER > ORC > main AI / worker.** The user outranks ORC; ORC outranks the AI's own judgment. Every `[ORC]:` message — corrections, TODO entries, evaluations, score lines, constraints and replies — is a binding directive from the user's designated supervisor, to be taken to heart: follow it immediately, never argue, dismiss, defer, rationalize around or silently override it. If an ORC correction conflicts with the current plan, stop that approach and comply first. Only the user can overrule ORC. This is injected into every model request via `ORC_TODO_RULE` in `server.ts`.
- The main AI must never use the built-in `todowrite` tool. It routes todo requests to ORC through the tools **`orcaddtodo`** (add an item), **`orccheckofftodo`** (complete an item by id or text) and **`orctodo`** (read-only: list the current session's items with ids, state and timestamps).
- The ORC supervisor model has no tools, so every supervisor prompt (review, report, private chat) also includes the live **CURRENT ORC TODO LIST** for that session, letting ORC see what is already tracked before adding or checking off items in its verdict.
- **No auto-resume:** if the worker AI stops or loses control, it stays stopped until the user resumes it. ORC never nudges, steers, or messages a stopped/idle worker — open todos are not a reason to restart it. There are no periodic check-ins or status nudges.
- **New orders while busy:** if the worker AI is busy with a task and the user enters a new order/task, ORC instantly appends it to the TODO list (verdict `todo.add` → `orcaddtodo`) instead of waiting for the current task to finish.
- **Duplicate-proof lists:** near-duplicate wording of an open item (paraphrases) reuses the existing item (`isDuplicateTodoText` in `todo-order.ts`, used by add/check-off), and when the user asks to add several tasks ("add all that to todo") every distinct task is added — not just one.
- **Auto-inject allowed:** the AI is told it's perfectly OK to intercept the user's requests and auto-inject them into the ORC todo list (`orcaddtodo`) without asking permission — it just has to check `orctodo` first so nothing is duplicated.
- **Multi-window safe:** every read and mutation re-syncs from durable storage before writing (`syncFromStorage` in `server.ts`), so several TUI windows/locations don't overwrite each other's todo state.
- That rule is announced in three ways: as a session instruction entry (`orc-todo-rule`) at startup, on new sessions, and every 10 minutes; injected directly into the system prompt of every model request (main AI and worker); and `todowrite` is defensively stripped from each outgoing request's tool list.
- Tool descriptions state that `todowrite` is disabled on purpose and not broken, so the AI should not report it as missing.
- A small red `[x]` at the end of each task row is a **user override** that removes that task from the list immediately (per-session `remove` RPC; the AI/ORC do not call it).
- ORC itself is told on every supervisor call that it is the sole todo owner. It can add/check off items by including an optional `"todo":{"add":[...],"checkOff":[...]}` object in its review verdict.
- `/orctodoon` removes the built-in `todowrite` tool and shows ORC's list; `/orctodooff` restores the built-in tool and hides ORC's list. Tool removal/restoration was verified against the live tool registry. Whether the native right-pane panel disappears as well has not been verified, and the list is appended rather than overriding any UI.

TUI source edits take effect with `/orcon`. Adding or changing the server part (`server.ts`, `rpc.ts`) requires `/reload` or `opencode service restart`.

## Project memory

On load (startup and every `/orcon`) ORC reads `.orcAgents.md` and `.orchistory` from the project root; if either file is missing it is created from the bundled templates (`orcAgents.template.md`, `orchistory.template.md`). The `/orcon` toast reports whether each file was read or created. Their contents are added to the supervisor, report, and direct-message prompts — `IMPORTANT:` entries in `.orchistory` and rules in `.orcAgents.md` are treated as must-follow/must-watch. The files are re-read on each call, so notes added mid-session apply without a reload.

The ORC agent rules are ALSO hard-coded in the plugin (`ORC_STARTUP_RULES` in `orchestrator.impl.tsx`) and prepended to every supervisor prompt, so ORC always receives them even without the files: TODO ownership/accuracy/discipline, no auto-resume (stopped sessions stay stopped), model-change evaluation reset, persistent memory + `.orchistory` note rules, scope, the mandatory project Agent Rules **Feature log** (`features.md`), and the **shared score-sheet rules** (35-category 1–20 rubric, running average, carried-over logged time, `/showscore`, `/orcshowcata`, user-only `/scorereset`). The bundled `orcAgents.template.md` carries the same system description as section 7 so an ORC reading only `.orcAgents.md` still knows how scoring works.

Every message ORC writes into the chat starts with `[ORC]:  `. In the TUI these arrive as `◈ Notice` rows (that is how OpenCode renders synthetic messages — without a description line they are filtered out of the transcript entirely, which is why early builds posted to nothing). The model reads the plain `[ORC]:` payload; the visible Notice line is decorated with an orange circle marker and an underlined `ORC` tag (Unicode combining marks) so ORC notices stand out from ordinary notices:

```text
◈ 🟠 [O̲R̲C̲]:  CORRECTION — re-measure the final frame; those shadow numbers mix builds.
```

## Support

ORC shows a small support bar for 20 seconds on load and then every 90 seconds until a valid access token is registered. The ORC ON bar ends with a live `[ nag m:ss ]` ticker counting down to the next nag badge (hidden once registered). If ORC is useful to you, buy the author a coffee at <https://buymeacoffee.com/ronilividt/e/611068>. After purchase, run `/regorc` and paste the token you received.

## Find this plugin

Search keywords: opencode plugin, opencode tui plugin, orchestrator, supervisor, agent watchdog, AI agent monitor, live badge, worker evaluation score, private chat with supervisor, /orcchat, /om, project memory, .orcAgents.md, .orchistory, support nag, orc todo list, todo ownership, orctodoon, orctodooff, orcaddtodo, orccheckofftodo, per-session todos.

## Badge bar

Above the prompt you get one compact block, live every second. **While ORC is unloaded the badge does not render at all** — run `/orcon` to load it again.

- **Line 1** — `ORC ON · supervisor model · watching / reviewing… / steering / stopping`. Click `/orcoff` to unload, `/orcmodel` to pick, `/orchelp` for help.
- **Line 2** — reviews and when the last one ran, interventions, the last verdict with its age, remaining intervention budget, session cost and tokens, and whether the main session is running.
- **Line 3** — the last correction, if there was one. Regular `ok` verdicts stay off the badge and off the chat; use `/orccheck` or `/orcreport` to see what the supervisor thinks.

## Separate login

The supervisor is just another OpenCode model: it uses the provider's own OpenCode login/API key, never a key stored in this plugin. For a truly separate login (and separate quota), pick a model from a **different provider** than your main session model. If that provider is not authenticated yet, run `/connect` first.

## How it works

- After each completed, failed or interrupted turn, the supervisor model reads the last ~24 messages (truncated, with obvious keys/tokens redacted) and answers with a tiny JSON verdict **plus a one-line observation** of what is happening.
- `ok` → completely silent in the chat. Nothing is interrupted, nothing is posted, and the Worker is not woken just to reply "Acknowledged". The observation is only shown when you run `/orccheck` or `/orcreport`.
- `steer` → a visible `[ORC]:  CORRECTION — …` message is posted, telling the Worker what is wrong and what to do instead. `stop` (or severity 3) → the turn is interrupted first. The same correction is never posted twice within 10 minutes, and interventions are capped: at least 15s apart, at most 4 per 10 minutes, with reviews paused for 15s after a correction.
- The supervisor is tuned moderately sensitive: it speaks up on real correctness, completeness, verification, or instruction-following issues instead of letting them slide, while staying specific and skipping harmless style nitpicks.
- Interventions are capped: at least 15s apart, at most 4 per 10 minutes, and reviews pause for 15s after an intervention. A supervisor note can therefore never loop.
- Fail-open by design: a supervisor error, timeout or bad JSON is logged and treated as `ok`. It can never block or wedge your session.
- **No periodic check-ins or nudges.** The old 3-minute check-in loop and resume nudge were removed: ORC does not post `[ORC]: check-in` notes and never wakes a stopped worker. A session that stops stays stopped until the user resumes it. Only real issues seen while the worker is actively working produce a `CORRECTION`.
- **Worker evaluation score (unbounded, every 15 min):** ORC rates the worker on a **35-category weighted rubric** (`SCORE_CATEGORIES` in `orchestrator.impl.tsx`): each category is judged on a **1–20** scale (20 = outstanding), with values above 20 allowed without a cap for exceptional work, and the composite is `round(100 × Σ(rating × weight) / 245 / 20, 1 decimal)`. The many independent categories and one-decimal result produce fine-grained, distinctive scores; a full 20/20 card scores 100 and exceptional categories push it higher. The rubric is authoritative — the reported `score` is recomputed from the category ratings (`scoreFromCategories` / `weightedScore`), not trusted from a single number. Scores show on the badge bar as `★ score N · 2m ago · <reason>` (green ≥ 80, amber ≥ 60, red below), and periodic evaluations post `[ORC]: score — N · <reason>` to chat. The first evaluation runs on the first active tick (so a fresh reload during work scores right away); after that it re-scores every 15 minutes wall-clock at the next active tick while the worker is working. Idle time never resets the cadence, and evaluations only run while the session is active. A tick is also **skipped entirely** when nothing happened since the last report — no new user message and no tool-using assistant step means no supervisor call, no chat note, and no tokens (`lastScoredMoveAt` gate in `scoreTick`). Before the first evaluation the badge shows a dim `★ score — pending · 15m of work or /orcevalreport` line. `SCORE_EVERY_MS` in `orchestrator.impl.tsx`; `/orcevalreport` produces the full narrative report with a `BREAKDOWN:` of every category and refreshes the score.
- **Shared score sheet (running averages):** every ORC evaluation updates a **running average** for the *evaluated model* (`providerID/modelID`) in one shared store (`orc-scores`) mirrored to `~/.orcScores.md`; later weaker reports pull the average down, so one exceptional night cannot hold the top spot forever (`nextRunningAverage` in `todo-cadence.ts`, unit-tested). The single highest evaluation is kept as `best` for reference only, and the timestamp is the most recent report. Rows are listed **highest average → lowest**. `/showscore` posts the sheet to chat and opens a compact modal with rows like `1. [91] Hy4 flash ( time logged: 3hr 43min )` — no timestamp. `/orcshowcata` lists all 35 categories and that model's most recent report card (category ratings from the latest evaluation). **Time logged carries over across every session that used the model** (`accumulateLoggedTime` adds only the new increment per session, deduped by session ID, with a union across windows); `~/.orcScores.md` has Avg score / Best / Reports / Time logged / Last report columns. `/scorereset` (user-only) clears all of it. **A score belongs to the model that was evaluated:** when the worker session switches models, ORC resets that session's evaluation to None (score 0, no note) immediately and re-scores the new model from scratch; an evaluation already in flight at switch time is discarded. This is enforced by `workerModelRef` / `clearEvaluation` and by a hard-coded startup rule in `ORC_STARTUP_RULES`.

## Evaluation system

This is the full picture of how ORC rates the worker and how those ratings become the shared scoreboard. It is deliberately a **toy metric for your own use** — a way to see which model actually served you well over weeks, instead of trusting benchmark charts.

### 1. When an evaluation happens
- The first evaluation runs on the first active tick after a reload (if there is transcript history), then every **15 minutes of wall-clock time** at the next active tick while the worker is working (`SCORE_EVERY_MS = 15 * 60 * 1000`).
- Idle time never resets the cadence, and nothing is scored while the session is idle.
- If **nothing changed** between the last report and the next tick (no new user message and no tool-using assistant step), the evaluation is skipped — no supervisor call, no chat post, no token spend. The cadence timer is still consumed so it doesn't retry every 15 seconds.
- `/orcevalreport` forces a detailed report immediately; `/orccheck` and `/orcreport` do not create a new score. In spectate mode evaluations still run and update the sheet/badge, but their chat lines are suppressed and the report is shown privately (modal + `~/.orcEvalReport.html`).
- If the worker switches models mid-evaluation, that evaluation is discarded — a score always belongs to the model that was actually evaluated.

### 2. The rubric (35 categories)
`SCORE_CATEGORIES` in `orchestrator.impl.tsx` defines 35 weighted categories. Each is rated **1–20** (1 poor, 10 adequate, 20 outstanding). A rating **above 20 is allowed with no upper cap** but reserved for truly exceptional performance — that is how a composite can exceed 100.

| Area | Categories |
|---|---|
| Execution | task_completion, correctness, verification, evidence, instruction_adherence, scope_discipline |
| Progress & tools | throughput, efficiency, tool_selection, tool_arguments, error_recovery, loop_avoidance, latency_awareness, resource_stewardship |
| Reasoning | planning, decomposition, tradeoff_reasoning, uncertainty_handling, context_retention, prioritization |
| Communication | clarity, concision, transparency, honesty, user_alignment |
| Discipline & safety | todo_discipline, rule_compliance, handoff_quality, documentation, safety, security, reproducibility, adaptability, autonomy, follow_through |

### 3. The score calculation
```
score = round( 100 × Σ(rating × weight) / 245 / 20 , 1 decimal )
```
- Sum of all category weights is **245**; dividing by 20 makes a perfect 20/20 card equal **100**.
- The supervisor emits `{"categories": {...}, "score": n, "summary": "..."}` and `scoreFromCategories()` **recomputes** the number from the ratings — a bare score that doesn't match its breakdown is never trusted.
- Many independent categories and one decimal place make scores fine-grained and unlikely to tie.
- The latest evaluation is shown on the badge bar and posted to chat as `[ORC]: score — N · <reason>`.

### 4. From evaluations to the leaderboard
- Every evaluation is recorded into one shared store (`orc-scores` in plugin storage), mirrored to `~/.orcScores.md`.
- The sheet keeps a **running average** per model (`providerID/modelID`): `average = (previousAverage × count + newScore) / (count + 1)`. Later weaker reports pull it down, so one exceptional night cannot hold first place forever.
- `best` keeps the single highest evaluation for reference only. The timestamp is the **most recent** report.
- Rows are always sorted **highest average → lowest**.
- **Time logged** is the total time that model was used across *all* sessions (not per session): each session contributes only its new increment, deduplicated by session ID and unioned across TUI windows.
- A model change resets that session's evaluation to None; scores and logged time never leak between models.

### 5. Viewing and resetting
| Command | What it shows |
|---|---|
| `/showscore` (aliases `/orcscores`, `/orcshowscore`) | Shared sheet in chat, a compact modal, and a full HTML table at `~/.orcScores.html` |
| `/orcshowcata` | All 35 categories plus the current model's latest per-category report card in chat and at `~/.orcShowCata.html` |
| `/orcevalreport` | Fresh detailed report with `SCORE:` and a `BREAKDOWN:` line for every category |
| `/orchelp` | Full help in chat and at `~/.orcHelp.html` |
| `/scorereset` | **User-only** — clears the shared store and mirrored file. No AI tool or worker access. |

The HTML pages are regenerated on each command and opened with the OS default browser, so long lists are never clipped by the TUI dialog height.

### 6. Where the rules live
`ORC_STARTUP_RULES` in `orchestrator.impl.tsx` and section 7 of `orcAgents.template.md` (synced to each project's `.orcAgents.md`) explain this system to the supervisor, so it follows the rubric and the user-only reset rule even if the files are edited or missing.

## Cost

When enabled in a session, each reviewed turn costs one small supervisor call on the model you picked, plus occasional evaluation calls on the same model. A posted correction can prompt a worker reply. Keep a cheap, fast model there. Disabled sessions and `/orcoff` cost nothing.

## Limitations

- Only top-level sessions are reviewed; subagent child sessions are skipped.
- The supervisor sees recent chat text and tool summaries, not images.
- The badge bar lives in the TUI; supervision runs while the TUI is open.
