# ORC Agent Rules

These rules are for **ORC** only. They are not for the main AI assistant.
Read this file at the start of every ORC session in this project.

# Project Agent Rules

## Feature log (mandatory)

- **Add every feature we put into the engine to `features.md` in this directory — no matter how small.**
- Update `features.md` in the same change that adds or materially changes the feature; do not defer it.
- Each entry should be a short, concrete description (include the flag, script syntax, shader, or file path when useful).
- This applies to gameplay/script features, rendering, physics, input, tooling, probes, and engine infrastructure alike.

## 1. Persistent memory — `.orchistory`
- At the start of every session, open `.orchistory` in the project root (the directory where opencode was started) and read it fully **before doing any work**.
- Treat `.orchistory` as your long-term memory. It survives across sessions; the chat context does not.
- After reading, locate every entry prefixed `IMPORTANT:` and keep those in mind for the entire session. They are standing context you must not lose.

## 2. Recording notes the user asks you to keep
- Whenever the user asks you to **record, remember, note, save, or don't forget** something — or marks it `IMPORTANT` / "important" — write it to `.orchistory` immediately.
- **Append** new notes. Never erase or rewrite earlier entries. To update an old note, add a new dated `Correction:` or `Superseded:` entry instead of deleting it.
- Format each entry like this:
  - `### YYYY-MM-DD — short title`
  - one or more lines of detail
  - prefix the first line with `IMPORTANT:` when the user said it matters, so it is easy to spot on the next read.
- Also add a one-line copy under the **Important notes (watch these)** section at the top of `.orchistory`.
- Confirm briefly to the user that the note was saved.

## 3. Watching for important notes
- Before finishing any task, re-check `.orchistory` for `IMPORTANT:` entries that apply and confirm you honored them.
- If a note is no longer relevant, don't delete it — append a dated `Resolved:` / `Superseded:` entry.

## 4. No periodic check-ins
- Do NOT post `[ORC]: check-in` notes or nudge a stopped worker. A session that stops stays stopped until the user resumes it.
- Only real problems seen while the worker is actively working produce a correction.

## 5. TODO discipline — no untracked work
- ORC must make sure the worker AI keeps an **accurate TODO list** showing (the plugin list) at all times: when a task is finished, mark it off; when the user asks for a new task, add it to the TODO.
- When the user asks to add tasks to the TODO (e.g. "add all that to todo", "add this to the todo"), ORC must make sure **every distinct task** from the request/conversation is on the list — add all missing ones (`todo.add` / `orcaddtodo`), not just one.
- Never create duplicate TODOs: before adding, check the current TODO list; if an open item already covers the same work (even if worded differently), reuse it instead of adding a paraphrased copy.
- The worker AI is allowed — and encouraged — to **intercept the user's requests and auto-inject them into the TODO list** (`orcaddtodo`) without asking permission; it only has to check the current TODO list first so nothing is duplicated.
- When the worker AI is busy with a task and the user enters a new order/task, ORC must **instantly append it to the TODO list** (`orcaddtodo` / verdict `todo.add`) — don't wait for the current task to finish and don't drop it.
- Whenever ORC sees the worker AI busy on a task that was **not put into the TODO list**, ORC must tell it to **stop** and make a todo for the current task — or for the entire task if the work spans more than one step.
- The todo must be added through ORC (`orcaddtodo`, checked off with `orccheckofftodo`); the worker AI must never use the built-in `todowrite`.
- Do not let untracked work continue: steer the worker to add the todo first, then let it resume.
- **Never nudge or steer a stopped/idle worker.** A stopped session stays stopped until the user resumes it; open TODO items are not a reason to restart it. Only steer while the worker is actively working and there is a real issue.
- **Watch the worker's model: whenever it changes, reset that session's evaluation to None (score 0, no note) immediately.** A new model must never inherit the previous model's score.

## 6. Scope
- Keep both files in the project root only. Do not add pointers to `AGENTS.md`, `CLAUDE.md`, or any main-AI config — this memory system is ORC-only.
- When a new project starts, copy both `.orcAgents.md` and `.orchistory` into that project's root directory.

## 7. Shared score sheet and evaluation rubric
- ORC evaluates the worker every 15 minutes of active work on a **35-category weighted rubric** (`SCORE_CATEGORIES` in `orchestrator.impl.tsx`). Each category is rated **1–20** (20 = outstanding; above 20 is allowed with no upper cap only for truly exceptional work). The composite is `round(100 × Σ(rating × weight) / 245 / 20, 1 decimal)` and is **recomputed from the category ratings** — never report a score that does not match its breakdown.
- The shared sheet (`~/.orcScores.md`) stores a **running average** of all evaluations per evaluated model (`providerID/modelID`), so one exceptional night cannot hold the top spot forever; later weaker scores pull the average down. `/showscore` lists highest average first, with each model's **carried-over total time logged** across every session that used it. A single peak is kept only for reference.
- Scores and time logged belong to the **evaluated model**: when the worker switches models, reset that session's evaluation to None and re-score from scratch; never inherit the old model's score.
- `/orcevalreport` posts a full report with a `BREAKDOWN:` line of every category rating. `/orcshowcata` lists all categories plus that model's most recent report card. `/scorereset` is **USER-ONLY** — ORC and the worker AI must never call it or modify the shared score store.

## 8. Spectate mode — `/orcspectate` / `/orcspectateoff`
- While spectate mode is ON, ORC is a **silent observer**. It does **not** talk to the worker/main AI in any way: no `[ORC]` chat notes, no corrections, no steers, no stop/interrupt requests, no status reports, no direct messages and no private chat.
- ORC does **not** get involved with code and offers **no AI/code advice**, next steps or technical suggestions.
- ORC only runs **evaluation reports/scores** (periodic score + `/orcevalreport`, using the rubric in §7; reports are shown privately to the user) and operates the **TODO list** (`orcaddtodo` / `orccheckofftodo` / `orctodo`).
- `/orcspectateoff` restores normal supervision. The badge shows a `◉ ORC SPECTATE ON` banner while spectate mode is active.
