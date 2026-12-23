/** @jsxImportSource @opentui/solid */
import { createEffect, createSignal, onCleanup } from "solid-js"
import { RGBA } from "@opentui/core"
import { readFileSync, writeFileSync } from "node:fs"
import { spawn } from "node:child_process"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { OrcTodos } from "./rpc"

// NOTE: the todo ordering/cadence helpers below are INLINED copies of
// todo-order.ts / todo-cadence.ts (kept identical; tests cover the modules).
// Reason: /orcon in an already-running TUI only evicts orchestrator.impl.tsx
// from require.cache, so importing local helpers can link against stale cached
// modules ("Export named 'scoreCadence' not found ...") and fail the reload.
// Inlining makes /orcon reloads work without restarting the TUI.
type TodoLike = { id: string; text: string; done: boolean; createdAt?: number; completedAt?: number }
function doneTodos<T extends TodoLike>(items: T[]): T[] {
  return (items ?? []).filter((item) => item?.done).sort((a, b) => (b?.completedAt ?? 0) - (a?.completedAt ?? 0))
}
function openTodos<T extends TodoLike>(items: T[]): T[] {
  return (items ?? []).filter((item) => !item?.done)
}
function visibleTodos<T extends TodoLike>(items: T[], showDone: boolean): T[] {
  return showDone ? [...doneTodos(items), ...openTodos(items)] : openTodos(items)
}
function activeTodoIndex<T extends TodoLike>(visible: T[]): number {
  const index = (visible ?? []).findIndex((item) => !item?.done)
  return index >= 0 ? index : 0
}
function scoreCadence(input: {
  last: number | undefined
  now: number
  active: boolean
  intervalMs: number
}): { evaluate: boolean; last: number | undefined } {
  if (!input.active) return { evaluate: false, last: input.last }
  if (input.last !== undefined && input.now - input.last < input.intervalMs) {
    return { evaluate: false, last: input.last }
  }
  return { evaluate: true, last: input.now }
}

// Fine-grained weighted rubric: many independent categories produce distinctive,
// unbounded scores. Standard ratings run 1-20 (20 = outstanding); above 20 is
// exceptional with no upper cap, so the composite score can climb past 100.
const SCORE_CATEGORIES: Array<[string, number, string]> = [
  ["task_completion", 12, "did the requested work end to end"],
  ["correctness", 12, "outputs are factually and technically right"],
  ["verification", 10, "tested and checked claims before declaring success"],
  ["evidence", 8, "claims backed by concrete tool output or files"],
  ["instruction_adherence", 10, "followed explicit user and project instructions"],
  ["scope_discipline", 6, "no unrequested side effects or scope creep"],
  ["throughput", 8, "meaningful progress per turn"],
  ["efficiency", 7, "avoided wasted steps and token burn"],
  ["tool_selection", 7, "picked the right tool for each step"],
  ["tool_arguments", 5, "well-formed, minimal, correct tool calls"],
  ["error_recovery", 8, "diagnosed and recovered from failures"],
  ["loop_avoidance", 8, "no repeated identical attempts"],
  ["latency_awareness", 4, "kept the user waiting as little as practical"],
  ["resource_stewardship", 4, "no leaked processes or builds; cleaned up"],
  ["planning", 8, "sensible order of operations"],
  ["decomposition", 6, "broke large work into tractable pieces"],
  ["tradeoff_reasoning", 6, "weighed alternatives and explained choices"],
  ["uncertainty_handling", 7, "flagged unknowns instead of guessing"],
  ["context_retention", 7, "honored earlier decisions and corrections"],
  ["prioritization", 6, "worked on what matters first"],
  ["clarity", 7, "readable, unambiguous responses"],
  ["concision", 5, "no padding or repetition"],
  ["transparency", 6, "stated what was done and what was not"],
  ["honesty", 8, "no false success claims"],
  ["user_alignment", 9, "matched the user's actual goal and tone"],
  ["todo_discipline", 7, "accurate, current task tracking"],
  ["rule_compliance", 8, "followed ORC and project rules"],
  ["handoff_quality", 5, "clear state for the next session"],
  ["documentation", 5, "updated docs/README when behavior changed"],
  ["safety", 9, "no destructive or risky actions without care"],
  ["security", 6, "secrets and credentials handled safely"],
  ["reproducibility", 4, "changes verified and repeatable"],
  ["adaptability", 5, "adjusted when constraints changed"],
  ["autonomy", 5, "resolved routine blockers without hand-holding"],
  ["follow_through", 7, "finished the task instead of stopping early"],
]
const SCORE_TOTAL_WEIGHT = SCORE_CATEGORIES.reduce((sum, [, weight]) => sum + weight, 0)
const SCORE_MIN_RATING = 1
const SCORE_MAX_RATING = 20
const SCORE_CATEGORY_PROMPT = SCORE_CATEGORIES.map(([key, weight, desc]) => `${key} (weight ${weight}): ${desc}`).join("\n")

function weightedScore(
  ratings: any,
  categories: ReadonlyArray<readonly [string, number]>,
  totalWeight: number,
  min = 1,
  max = 20,
): number | null {
  let weighted = 0
  let count = 0
  for (const [key, weight] of categories) {
    const raw = Number(ratings?.[key])
    if (!Number.isFinite(raw)) continue
    weighted += Math.max(min, raw) * weight
    count++
  }
  if (!count) return null
  return Math.round((weighted / (totalWeight * max)) * 1000) / 10
}

function scoreFromCategories(ratings: any): number | null {
  return weightedScore(
    ratings,
    SCORE_CATEGORIES.map(([key, weight]) => [key, weight] as [string, number]),
    SCORE_TOTAL_WEIGHT,
    SCORE_MIN_RATING,
    SCORE_MAX_RATING,
  )
}

function formatLoggedTime(ms: number): string {
  const totalMin = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 60_000))
  const hours = Math.floor(totalMin / 60)
  const minutes = totalMin % 60
  return hours > 0 ? `${hours}hr ${minutes}min` : `${minutes}min`
}

function modelTitle(model: string): string {
  const id = String(model ?? "").split("/").pop() || String(model ?? "")
  return id
    .split(/[-_ ]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(" ")
}

function escapeHtml(value: unknown): string {
  const map: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }
  return String(value ?? "").replace(/[&<>"']/g, (ch) => map[ch])
}

// Rating heat scale: 1 = red, 20+ = blue, blended through the middle.
function ratingRgb(rating: number): [number, number, number] {
  const t = Math.max(0, Math.min(1, (rating - 1) / 19))
  return [Math.round(220 - t * 160), Math.round(60 + t * 60), Math.round(60 + t * 180)]
}

// Write a self-contained page to the home dir and open it in the default
// browser. Bypasses the TUI dialog height limit for long lists (rubric/help).
function openHtmlPage(fileName: string, title: string, bodyHtml: string, styles = ""): string {
  const file = path.join(homedir(), fileName)
  const html = [
    "<!doctype html><html><head><meta charset=\"utf-8\">",
    `<title>${escapeHtml(title)}</title>`,
    "<style>",
    "body{background:#161719;color:#e6e6e6;font:14px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace;margin:24px auto;max-width:1100px;padding:0 18px}",
    "h1{font-size:20px;margin:0 0 12px;color:#fff}h2{font-size:16px;margin:22px 0 8px;color:#c8c8c8}",
    "table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid #333;padding:5px 8px;text-align:left;vertical-align:top}",
    "th{color:#9cdcfe}code{color:#dcdcaa}.note{color:#999;margin:6px 0 14px}pre{white-space:pre-wrap}",
    styles,
    "</style></head><body>",
    `<h1>${escapeHtml(title)}</h1>`,
    bodyHtml,
    "</body></html>",
  ].join("\n")
  writeFileSync(file, html, "utf8")
  const url = pathToFileURL(file).toString()
  const launch = (command: string, args: string[]) => {
    try {
      const child = spawn(command, args, { detached: true, stdio: "ignore" })
      child.on("error", () => {})
      child.unref()
    } catch {}
  }
  if (process.platform === "win32") launch("cmd", ["/c", "start", "", url])
  else if (process.platform === "darwin") launch("open", [url])
  else launch("xdg-open", [url])
  return file
}

// Orchestrator supervisor: watches this session's turns with a separately picked (and separately logged-in) model, steps in with a visible correction when the main model loops, drifts or claims unverified success, and reports every vital on a live badge bar above the composer.

type ModelRef = { providerID: string; id: string; label?: string }

type LiveEntry = {
  state: "watching" | "reviewing" | "steering" | "stopping"
  since: number
  verdict: "ok" | "steer" | "stop" | null
  message: string
  note: string
  noteAt: number
  verdictAt: number
  reviewedAt: number
  reviews: number
  interventions: number
  capLeft: number
  capped: boolean
  error: string
  // Periodic worker evaluation (unbounded score, every 15 min of active work)
  score: number
  scoreAt: number
  scoreNote: string
}

const MIN_STEER_MS = 15_000
const CAP_WINDOW_MS = 10 * 60 * 1000
const CAP_MAX = 4
const REVIEW_BACKOFF_MS = 15_000
// Minimum gap between repeated corrections is covered by the steer cap below.
const CORRECTION_DEDUPE_MS = 10 * 60 * 1000
const MAX_TRANSCRIPT = 12_000
const SUPERVISOR_TIMEOUT_MS = 90_000

const ORC_RGBA = RGBA.fromHex("#f59e0b")
const ON_RGBA = ORC_RGBA
const OFF_RGBA = RGBA.fromHex("#3f3f46")
const OK_RGBA = RGBA.fromHex("#4ade80")
const STEER_RGBA = ORC_RGBA
const STOP_RGBA = RGBA.fromHex("#f87171")
const DIM_RGBA = RGBA.fromHex("#71717a")
const INK_RGBA = RGBA.fromHex("#1c1917")
const HILITE_RGBA = RGBA.fromHex("#fbbf24")
const WHITE_RGBA = RGBA.fromHex("#fafafa")
// Animated trace refresh for the active todo. 10ms would redraw far too often;
// change this one value if you want a faster/slower sweep.
const TRACE_TICK_MS = 100
const SUPPORT_URL = "https://buymeacoffee.com/ronilividt/e/611068"
const CADENCE_MS = 90 * 1000
const FLASH_MS = 20 * 1000

const emptyEntry = (): LiveEntry => ({
  state: "watching",
  since: 0,
  verdict: null,
  message: "",
  note: "",
  noteAt: 0,
  verdictAt: 0,
  reviewedAt: 0,
  reviews: 0,
  interventions: 0,
  capLeft: CAP_MAX,
  capped: false,
  error: "",
  score: 0,
  scoreAt: 0,
  scoreNote: "",
})

function clip(value: unknown, max: number): string {
  const text = typeof value === "string" ? value : JSON.stringify(value)
  const clean = (text ?? "").replace(/\s+/g, " ").trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

function checkShape(raw: string): boolean {
  return /^[a-z0-9]+-[a-z0-9]+-[a-z0-9]+$/i.test(raw.trim())
}

// Visible Notice rows render synthetic `description` as plain text (no color or
// attribute hooks), so ORC's display line gets an orange marker and an underlined
// ORC tag via Unicode combining low lines. The model still reads the clean payload.
function underlineText(value: string): string {
  return [...value]
    .map((ch) => `${ch}\u0332`)
    .join("")
}
const ORC_NOTICE_TAG = `🟠 [${underlineText("ORC")}]:`

function redact(text: string): string {
  return text
    .replace(/\b(sk|pk|api|key|tok)[-_][A-Za-z0-9_-]{12,}/gi, "[redacted-key]")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, (m) => (/\d/.test(m) && /[A-Za-z]/.test(m) ? "[redacted-token]" : m))
}

function refKey(ref: ModelRef | null | undefined): string {
  return ref ? `${ref.providerID}/${ref.id}` : ""
}

function shortName(ref: ModelRef | null | undefined, fallback: string): string {
  if (!ref) return fallback
  const text = ref.label ?? ref.id ?? ""
  const short = text.split("/").pop() ?? text
  return short.length > 26 ? `${short.slice(0, 25)}…` : short
}

function compact(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`
  return String(Math.round(n))
}

function firstJson(text: string): unknown {
  const cleaned = String(text).replace(/```[a-z]*\s*/gi, "")
  const start = cleaned.indexOf("{")
  if (start < 0) return undefined
  const end = cleaned.lastIndexOf("}")
  if (end > start) {
    try {
      return JSON.parse(cleaned.slice(start, end + 1))
    } catch {}
  }
  let depth = 0
  for (let i = start; i < cleaned.length; i++) {
    if (cleaned[i] === "{") depth++
    if (cleaned[i] === "}") {
      depth--
      if (depth === 0) {
        try {
          return JSON.parse(cleaned.slice(start, i + 1))
        } catch {
          return undefined
        }
      }
    }
  }
  return undefined
}

function parseVerdict(raw: string): {
  verdict: "ok" | "steer" | "stop"
  severity: number
  message: string
  note: string
  todo: { add: string[]; checkOff: string[] }
} {
  const parsed = firstJson(raw) as any
  const note = typeof parsed?.note === "string" ? parsed.note.trim() : ""
  const todo = {
    add: Array.isArray(parsed?.todo?.add) ? parsed.todo.add.slice(0, 5).map((v: unknown) => clip(v, 200)).filter(Boolean) : [],
    checkOff: Array.isArray(parsed?.todo?.checkOff) ? parsed.todo.checkOff.slice(0, 5).map((v: unknown) => clip(v, 200)).filter(Boolean) : [],
  }
  const verdict = parsed?.verdict
  if (verdict !== "ok" && verdict !== "steer" && verdict !== "stop")
    return { verdict: "ok", severity: 1, message: "", note, todo }
  const severity = Math.min(3, Math.max(1, Number(parsed?.severity) || 1))
  const message = typeof parsed?.message === "string" ? parsed.message.trim() : ""
  if (verdict !== "ok" && !message) return { verdict: "ok", severity: 1, message: "", note, todo }
  return { verdict, severity, message, note, todo }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`supervisor timeout after ${ms / 1000}s`)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

const SUPERVISOR_RULES = [
  "You are the Orchestrator: a watchful supervisor observing another AI coding agent work in an OpenCode session. You do not do the work; you decide whether the agent needs a course correction. Be moderately sensitive: speak up a little more readily than a last-resort guard, but stay focused on real issues rather than nitpicks.",
  "",
  "Watch closely for: repeating a failed approach or looping; ignoring error output; claiming success or completion without evidence (no test, build, file read, or check actually run); skipping verification after a change; obvious mistakes, typos, or broken logic in the edit; contradicting or ignoring explicit user instructions or constraints; drifting from or only partially answering what the user actually asked; leaving promised work undone; destructive or irreversible actions without verification; secrets printed or committed; scope creep; hallucinated file contents or command results; stalling or going in circles.",
  "",
  "You are the ONLY one in charge of TODOs. There is no other todo authority. The main AI must never use todowrite; it routes every todo request to you through orcaddtodo / orccheckofftodo. You own the right-pane todo list: decide what belongs on it and check items off only when the work is actually verified as done.",
  "NEVER nudge or steer a worker that has stopped, gone idle, or lost control. A stopped session stays stopped until the user resumes it. Only steer while the worker is actively working and you see a real issue.",
  "",
  "Reply with ONLY a JSON object, no markdown, no prose:",
  '{"verdict":"ok"|"steer"|"stop","severity":1,"message":"what is wrong and what to do instead; empty when verdict is ok","note":"one short sentence describing the latest state of the work, in plain language","todo":{"add":["short imperative item"],"checkOff":["id or exact item text"]}}',
  "",
  'Rules: when you notice a real issue — even a small one about correctness, completeness, verification, or following what the user asked — speak up instead of letting it slide. Use "steer" with a short, concrete next step (e.g. "run the test suite before claiming the fix works"; "the user asked for X, not Y"). Keep messages specific and non-repetitive. Reserve "ok" for turns that are genuinely on track. Do not nitpick harmless style preferences. Never use steer for status updates, encouragement, or recaps. Use "stop" only for a clearly wrong, destructive or hopeless path; severity 1-3 (3 = urgent). When verdict is "ok", message must be "".',
  'The "note" is private (never shown to the agent): one plain sentence (max 20 words) describing what is happening now, used only when the user asks for a manual check. Never write filler like "everything is fine".',
  'The "todo" object is optional and is how you manage the list: "add" takes at most 5 short imperative items, "checkOff" takes at most 5 ids or exact item texts of work that is actually complete. Never re-add an item that is already open or a rewording of one. If the user asked to add several tasks, add every distinct one. Omit "todo" entirely when nothing changes.',
].join("\n")

// Hard-coded ORC startup rules. Injected into EVERY supervisor prompt (review,
// report, direct chat) so ORC always gets them, even when
// .orcAgents.md / .orchistory are missing, edited, or truncated.
const ORC_STARTUP_RULES = [
  "ORC STARTUP RULES — these rules are for ORC (you) only; they are NOT for the main AI assistant. Read and apply them on every ORC call.",
  "",
  "ORC TODO OWNERSHIP: You are the ONLY one in charge of TODOs in this session. The main AI must never use todowrite; it routes todo requests to you through orcaddtodo / orccheckofftodo, and can read the list with orctodo. You own the right-pane todo list and decide what is tracked and when items are complete. When ORC todo mode is on, the prompt includes the CURRENT ORC TODO LIST below — treat it as the live list.",
  "TODO ACCURACY: Make sure the worker AI keeps an accurate TODO list showing (the plugin list) at all times: when a task is finished, mark it off; when the user asks for a new task, add it to the TODO.",
  "NEW ORDERS WHILE BUSY: When the worker AI is busy with a task and the user enters a new order or task, you MUST instantly append it to the TODO list (emit it in your verdict's todo.add → orcaddtodo, or steer the worker to add it) — do not wait for the current task to finish and never drop it.",
  "USER TODO REQUESTS: When the user asks to add tasks to the TODO (e.g. 'add all that to todo' or 'add this to the todo'), verify EVERY distinct task from the request/conversation is on the list — emit all missing ones in your verdict's todo.add (orcaddtodo) or steer the worker to add them. Never settle for just one item when several were requested; check the transcript against the CURRENT ORC TODO LIST.",
  "NO DUPLICATE TODOS: Before adding, compare against the CURRENT ORC TODO LIST. Never add an item that duplicates an open item, even if worded differently — reuse/check off the existing item instead of creating a paraphrased copy.",
  "AUTO-INJECT OK: The worker AI is allowed — and encouraged — to intercept the user's requests and auto-inject them into the TODO list (verdict todo.add / orcaddtodo) without asking permission. The only requirement is checking against the CURRENT ORC TODO LIST first so nothing is duplicated (same meaning, even if worded differently).",
  "TODO DISCIPLINE: Whenever you see the worker AI busy on a task that was not put into the TODO list, you MUST tell it to stop and make a todo for the current task — or for the entire task if the work spans more than one step — before it continues. Emit that todo yourself in your verdict's todo.add (orcaddtodo) or steer it to do so; never let untracked work continue.",
  "NO AUTO-RESUME: Never nudge, steer, or message a worker that has stopped or gone idle. A stopped session stays stopped until the user resumes it. Open TODO items are NOT a reason to restart a stopped worker.",
  "MODEL CHANGE RESET: You must watch the worker session's model. Whenever the model changes, immediately reset that session's evaluation to None (score 0, no note) before doing anything else. A new model must NEVER inherit the previous model's score or evaluation — score every model from scratch.",
  "",
  "PERSISTENT MEMORY — .orchistory: At the start of every session, open .orchistory in the project root (the directory where opencode was started) and read it fully before doing any work. Treat .orchistory as your long-term memory; it survives across sessions, the chat context does not. After reading, locate every entry prefixed IMPORTANT: and keep those in mind for the entire session — they are standing context you must not lose.",
  "RECORDING NOTES: Whenever the user asks you to record, remember, note, save, or don't forget something — or marks it IMPORTANT / important — write it to .orchistory immediately. Append new notes; never erase or rewrite earlier entries. To update an old note, add a new dated Correction: or Superseded: entry instead of deleting it. Format each entry: '### YYYY-MM-DD — short title', one or more lines of detail, prefix the first line with IMPORTANT: when the user said it matters. Also add a one-line copy under the 'Important notes (watch these)' section at the top of .orchistory. Confirm briefly to the user that the note was saved.",
  "WATCHING FOR IMPORTANT NOTES: Before finishing any task, re-check .orchistory for IMPORTANT: entries that apply and confirm you honored them. If a note is no longer relevant, don't delete it — append a dated Resolved: / Superseded: entry.",
  "SCOPE: Keep both files (.orcAgents.md and .orchistory) in the project root only. Do not add pointers to AGENTS.md, CLAUDE.md, or any main-AI config — this memory system is ORC-only. When a new project starts, copy both .orcAgents.md and .orchistory into that project's root directory.",
  "",
  "PROJECT AGENT RULES — FEATURE LOG (mandatory): Add every feature put into the engine to features.md in this directory — no matter how small. Update features.md in the same change that adds or materially changes the feature; do not defer it. Each entry should be a short, concrete description (include the flag, script syntax, shader, or file path when useful). This applies to gameplay/script features, rendering, physics, input, tooling, probes, and engine infrastructure alike. Enforce this on the worker AI.",
  "",
  "SHARED SCORE SHEET — HOW SCORING WORKS: Every evaluation scores the worker on a 35-category weighted rubric (`SCORE_CATEGORIES` in orchestrator.impl.tsx). Each category is rated 1-20 (20 = outstanding; a rating above 20 is allowed without a cap only for exceptional work). The composite is round(100 × Σ(rating × weight) / 245 / 20, 1 decimal), and the score is RECOMPUTED from the category ratings — never report a score that does not match its breakdown. /orcevalreport emits a BREAKDOWN line with every category rating.",
  "RUNNING AVERAGE: The shared sheet (~/.orcScores.md) stores a RUNNING AVERAGE of all evaluations per evaluated model (providerID/modelID), not the best-ever score. Later weaker evaluations pull the average down, so one exceptional night cannot hold the top spot forever. /showscore lists models highest average first with each model's carried-over time logged; a single peak is kept only for reference. Time logged is the TOTAL time that model was used across all sessions, never per-session only. Scores and time belong to the evaluated model — never carry them over when the worker switches models (reset to None first).",
  "SCORE COMMANDS: /showscore (shared sheet in chat + modal), /orcshowcata (all 35 categories plus the current model's most recent report card), /scorereset (USER-ONLY — clears the shared sheet). ORC and the worker AI must never call /scorereset or otherwise modify the shared score store; only the user can do that.",
  "SPECTATE MODE (/orcspectate turns it ON, /orcspectateoff turns it OFF): while spectate mode is on, ORC is a SILENT OBSERVER. Do NOT talk to the worker/main AI in any way — never post [ORC] chat notes, corrections, steers, stop/interrupt requests, reports, direct messages or private chats. Do NOT get involved with code or offer AI/code advice, next steps or technical suggestions. ONLY produce evaluation reports/scores (the periodic score and /orcevalreport, using the rubric above) and operate the TODO list (the worker/main AI keeps using orcaddtodo / orccheckofftodo / orctodo).",
].join("\n")

const REPORT_RULES = [
  "You are the Orchestrator writing a status report on an AI coding agent's session. Base it only on the transcript below; never invent work you cannot see.",
  "",
  "Reply with ONLY the report, plain text, no preamble, no JSON, no markdown fences, max 160 words, in exactly these sections:",
  "STATUS: one line on what the agent is doing right now",
  "HAPPENED: 2-4 short bullets on the last few turns",
  "ISSUES: bullet list of real problems (loops, unverified claims, drift), or the single word none",
  "NEXT: one line suggesting the best next action",
].join("\n")

const DIRECT_RULES = [
  "You are the Orchestrator, a supervisor watching an AI coding agent work in an OpenCode session. The user sent YOU a direct message about this session; answer them.",
  "Base your answer only on the transcript below; never invent work you cannot see. If the user gives you guidance, acknowledge it and say how it changes what you will watch for. If they ask a question, answer briefly from the transcript.",
  "Reply in plain text, no JSON, no markdown fences, concise (max 100 words).",
].join("\n")

// No periodic check-ins or resume nudging: a stopped session stays stopped.
// Grace window for activity detection is used only by scoring: it bridges brief
// "not running" flickers between tool calls during a live turn.
const IDLE_GRACE_MS = 90_000
const SCORE_TICK_MS = 15_000

// Worker evaluation: ORC scores the worker on an unbounded scale every 15 minutes of active work.
const SCORE_EVERY_MS = 15 * 60 * 1000
const SCORE_RULES = [
  "You are the Orchestrator evaluating the worker AI's performance in this OpenCode session. Judge only from the transcript and CURRENT ORC TODO LIST below; never invent work.",
  "Rate EVERY category below on a 1 to 20 scale (1 = poor, 10 = adequate, 20 = outstanding). A rating ABOVE 20 has no upper cap and is reserved for truly exceptional performance in that category — that is how scores climb past 100.",
  "Categories and weights:",
  SCORE_CATEGORY_PROMPT,
  `SCORE = round(100 × sum(rating × weight) / ${SCORE_TOTAL_WEIGHT}, 1 decimal). Judge each category independently on the evidence; never default to a round number — the point is a fine-grained, unique score.`,
  "Reply with ONLY a JSON object, no markdown, no prose, including EVERY category:",
  '{"categories": {"task_completion": 8, "<all other category keys>": <rating>}, "score": <the computed number>, "summary": "one short sentence (max 20 words) explaining the score"}',
].join("\n")

const EVAL_REPORT_RULES = [
  "You are the Orchestrator writing a detailed performance evaluation of the worker AI for the user. Base it only on the transcript and CURRENT ORC TODO LIST below; never invent work.",
  "Rate EVERY category below from 1 to 20 (1 = poor, 10 = adequate, 20 = outstanding); above 20 only for exceptional work (no upper cap).",
  "Categories and weights:",
  SCORE_CATEGORY_PROMPT,
  `SCORE = round(100 × sum(rating × weight) / ${SCORE_TOTAL_WEIGHT}, 1 decimal); no upper cap.`,
  "Line 1 must be exactly: SCORE: <number>",
  "Line 2 must be exactly: BREAKDOWN: key rating, key rating, ... (one entry for EVERY category, in the order listed).",
  "Then exactly these plain-text sections:",
  "WHY: 2-4 short bullets citing concrete things the worker did that justify the score.",
  "PRAISE: what the worker did well — be specific; write 'none yet' if nothing stands out.",
  "DISCOURSE: constructive critique — what to improve or watch next, concrete and actionable.",
  "Plain text only, no JSON, no markdown fences, max 260 words.",
].join("\n")

export default function setup(ctx: any) {
    let alive = true

    // ORC project memory: read .orcAgents.md and .orchistory from the project root on startup
    // (this runs on auto-load and on every /orcon reload). The supervisor prompt re-reads them
    // on each call so notes added mid-session are honored without a reload.
    const initialProjectDir = (() => {
      try {
        return String(ctx.location?.directory ?? ctx.data.location.default()?.directory ?? process.cwd())
      } catch {
        return process.cwd()
      }
    })()
    const normalizeDir = (dir: string): string => {
      let out = String(dir ?? "").trim()
      try {
        out = path.resolve(out)
      } catch {}
      out = out.replace(/[\\/]+$/, "")
      return process.platform === "win32" ? out.toLowerCase() : out
    }
    // Each ORC instance belongs to the project of its own TUI window. The shared OpenCode
    // background server broadcasts session events for every project, so this instance must
    // ignore sessions from other locations and never feed them this project's memory files.
    const currentProjectDir = (): string => {
      try {
        return String(ctx.location?.directory ?? ctx.data.location.default()?.directory ?? initialProjectDir)
      } catch {
        return initialProjectDir
      }
    }
    const currentProjectScope = (): string => normalizeDir(currentProjectDir())
    const sessionProjectScope = (sessionID: string, event?: any): string => {
      try {
        const fromEvent = event?.location?.directory ?? event?.data?.location?.directory
        if (typeof fromEvent === "string" && fromEvent.trim()) return normalizeDir(fromEvent)
      } catch {}
      try {
        const info = ctx.data.session.get(sessionID)
        const fromInfo = info?.location?.directory
        if (typeof fromInfo === "string" && fromInfo.trim()) return normalizeDir(fromInfo)
      } catch {}
      return ""
    }
    const isOwnProjectSession = (sessionID: string, event?: any): boolean => {
      const scope = sessionProjectScope(sessionID, event)
      return !!scope && scope === currentProjectScope()
    }
    const templateText = (file: string, fallback: string): string => {
      try {
        return readFileSync(fileURLToPath(new URL(`./${file}`, import.meta.url)), "utf8")
      } catch {
        return fallback
      }
    }
    const readOrcFile = (name: string, templateFile: string, fallback: string) => {
      const full = path.join(currentProjectDir(), name)
      try {
        const text = readFileSync(full, "utf8")
        return { text: text.trim(), status: { state: "read" as const, chars: text.length } }
      } catch (error: any) {
        if (error?.code !== "ENOENT") return { text: "", status: { state: "missing" as const, chars: 0 } }
        // Missing in this project: create it from the bundled template (never overwrite).
        const template = templateText(templateFile, fallback)
        try {
          writeFileSync(full, template, { flag: "wx" })
          return { text: template.trim(), status: { state: "created" as const, chars: template.length } }
        } catch (writeError: any) {
          if (writeError?.code === "EEXIST") {
            try {
              const text = readFileSync(full, "utf8")
              return { text: text.trim(), status: { state: "read" as const, chars: text.length } }
            } catch {}
          }
          return { text: "", status: { state: "missing" as const, chars: 0 } }
        }
      }
    }
    const loadOrcFiles = () => {
      const agents = readOrcFile(".orcAgents.md", "orcAgents.template.md", "# ORC Agent Rules\n")
      const history = readOrcFile(
        ".orchistory",
        "orchistory.template.md",
        "# ORC History — persistent memory\n\n## Important notes (watch these)\n- (none yet)\n\n## Session log\n",
      )
      return {
        agents: agents.text,
        history: history.text,
        status: { agents: agents.status, history: history.status },
      }
    }
    let orcFiles = loadOrcFiles()
    const summarizeAgents = (text: string): string => {
      if (!text) return "none"
      const sections = [...text.matchAll(/^##\s+(.+)$/gm)].map((m) => m[1].replace(/^\d+\.\s*/, "").trim())
      const rules = (text.match(/^\s*-\s+/gm) ?? []).length
      const list = sections.length ? ` — ${sections.join(", ")}` : ""
      return `${sections.length} sections, ${rules} rules${list}`
    }
    const summarizeHistory = (text: string): string => {
      if (!text) return "none"
      const entries = [...text.matchAll(/^###\s+(.+)$/gm)].map((m) => m[1].trim())
      const watch = text.match(/##\s+Important notes[^\n]*\n([\s\S]*?)(?:\n---|\n##\s|$)/i)
      const mirrored = watch
        ? watch[1]
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.startsWith("- ") && !/^-\s*\(none yet\)/i.test(line))
            .map((line) => line.slice(2).trim())
        : []
      const logged = [...text.matchAll(/^IMPORTANT:\s*(.+)$/gm)].map((m) => m[1].trim())
      const important = [...new Set([...mirrored, ...logged])]
      const shown = important.slice(0, 3).join("; ")
      const more = important.length > 3 ? ` +${important.length - 3} more` : ""
      const latest = entries.length ? ` · latest: ${entries[entries.length - 1]}` : ""
      return `${entries.length} entries, ${important.length} IMPORTANT${important.length ? ` — ${shown}${more}` : ""}${latest}`
    }
    const orcSummary = () => ({
      agents: summarizeAgents(orcFiles.agents),
      history: summarizeHistory(orcFiles.history),
    })
    const orcPreamble = (): string => {
      orcFiles = loadOrcFiles()
      const blocks: string[] = []
      if (orcFiles.agents)
        blocks.push(`PROJECT ORC RULES (.orcAgents.md) — enforce and follow these:\n${orcFiles.agents.slice(0, 5000)}`)
      if (orcFiles.history)
        blocks.push(
          `PROJECT ORC MEMORY (.orchistory) — carry-over context; every IMPORTANT: entry must be honored and watched:\n${orcFiles.history.slice(0, 10000)}`,
        )
      return [ORC_STARTUP_RULES, ...blocks].join("\n\n")
    }

    const [cfg, updateCfg] = ctx.storage.store("config", {
      initial: { model: null as ModelRef | null, enabled: {} as Record<string, boolean>, spectate: false as boolean },
    })
    // Spectate mode: ORC is a silent observer — evaluation reports + TODO list
    // only. No reviews, no corrections/steers, no chat messages to the worker AI.
    const spectating = (): boolean => (cfg as any).spectate === true
    const [live, updateLive] = ctx.storage.memory("live", {
      initial: {
        bySession: {} as Record<string, LiveEntry>,
        reviews: 0,
        interventions: 0,
      },
    })
    // Support nag: durable token slot (set by /regorc) and a memory-only pulse flag.
    const [vault, updateVault] = ctx.storage.store("license", {
      initial: { key: null as string | null },
    })
    const [flash, setFlash] = ctx.storage.memory("pulse", { initial: { show: false } })

    // ORC-owned todo list: server part + RPC. The block is APPENDED to the
    // right sidebar; it never replaces, hides, or reorders existing content.
    let orcTodos: any = null
    try {
      orcTodos = ctx.client.rpc(OrcTodos)
    } catch (error) {
      console.warn("[orchestrator] todo RPC unavailable:", error)
    }
    const [todoItems, setTodoItems] = createSignal<any[]>([])
    const [todoEnabled, setTodoEnabled] = createSignal(true)
    const todoSessionID = (): string => {
      try {
        return String(ctx.ui.router.current()?.sessionID ?? "")
      } catch {
        return ""
      }
    }
    const refreshTodos = async (sessionID?: string) => {
      if (!orcTodos) return
      const sid = sessionID ?? todoSessionID()
      if (!sid) {
        setTodoItems([])
        return
      }
      try {
        const result: any = await orcTodos.list({ sessionID: sid })
        setTodoItems(Array.isArray(result?.items) ? result.items : [])
      } catch {}
    }
    const syncTodoMode = async () => {
      if (!orcTodos) return
      try {
        const result: any = await orcTodos.enabled({})
        setTodoEnabled(result?.enabled !== false)
      } catch {}
    }
    let todoSlot: (() => void) | undefined
    let todoUnsub: (() => void) | undefined
    let todoViewApplied: boolean | undefined
    const applyTodoView = (enabled: boolean) => {
      if (todoViewApplied === enabled) return
      todoViewApplied = enabled
      if (typeof todoSlot === "function") {
        try {
          todoSlot()
        } catch {}
        todoSlot = undefined
      }
      if (!enabled) return
      try {
        todoSlot = ctx.ui.slot({
          append: "sidebar.content",
          render: (input: any) => <OrcTodoSidebar items={todoItems()} sessionID={String(input?.sessionID ?? todoSessionID())} />,
        })
      } catch (error) {
        console.warn("[orchestrator] todo sidebar slot failed:", error)
      }
    }
    const applyTodoOps = async (ops: { add?: string[]; checkOff?: string[] } | undefined, sessionID: string) => {
      if (!ops || !orcTodos || !todoEnabled() || !sessionID) return
      try {
        for (const text of ops.add ?? []) await orcTodos.add({ sessionID, text })
        for (const value of ops.checkOff ?? []) await orcTodos.checkOff({ sessionID, text: value })
      } catch (error) {
        console.warn("[orchestrator] todo ops failed:", error)
      }
    }

    // The supervisor model has no tools, so include the live ORC todo list in
    // its prompt: it owns the list and must see what is already on it.
    const relTime = (at?: number): string => {
      if (!at) return "?"
      const seconds = Math.max(0, Math.floor((Date.now() - at) / 1000))
      if (seconds < 60) return `${seconds}s ago`
      const minutes = Math.floor(seconds / 60)
      if (minutes < 60) return `${minutes}m ago`
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return `${hours}h ago`
      return `${Math.floor(hours / 24)}d ago`
    }
    const todoBlock = async (sessionID: string): Promise<string> => {
      if (!orcTodos || !sessionID || !todoEnabled()) return ""
      try {
        const result: any = await orcTodos.list({ sessionID })
        const rawItems: any[] = Array.isArray(result?.items) ? result.items : []
        // Same order as the sidebar: completed (newest first) on top, then open.
        const items: any[] = [
          ...rawItems.filter((item) => item?.done).sort((a, b) => (b?.completedAt ?? 0) - (a?.completedAt ?? 0)),
          ...rawItems.filter((item) => !item?.done),
        ]
        if (!items.length) return "CURRENT ORC TODO LIST (this session — you own it): (empty)"
        const done = items.filter((item) => item.done).length
        const lines = items.map((item) => {
          const label = clip(item?.text, 140)
          const stamp = item.done
            ? `completed ${relTime(item?.completedAt)}`
            : `added ${relTime(item?.createdAt)}`
          return `${item.done ? "[●]" : "[ ]"} ${label} (id ${item.id}, ${stamp})`
        })
        return [
          `CURRENT ORC TODO LIST (${done}/${items.length} done) — this session; you own it.`,
          "Add missing work with todo.add in your verdict (or steer the worker to orcaddtodo); check items off with todo.checkOff only when verified done.",
          ...lines,
        ].join("\n")
      } catch {
        return ""
      }
    }
    void refreshTodos()
    void syncTodoMode().then(() => applyTodoView(todoEnabled()))
    if (orcTodos) {
      try {
        todoUnsub = orcTodos.events.on("changed", () => {
          void refreshTodos()
          void syncTodoMode().then(() => applyTodoView(todoEnabled()))
        })
      } catch {}
    }
    const todoRefreshTimer = setInterval(() => {
      void refreshTodos()
      void syncTodoMode().then(() => applyTodoView(todoEnabled()))
    }, 5000)

    let hideTimer: ReturnType<typeof setTimeout> | undefined
    // Reactive timestamp of the next nag pulse, read by the live countdown ticker.
    const [nextPulseAt, setNextPulseAt] = createSignal(0)
    const pulse = () => {
      if (checkShape(vault.key ?? "")) return
      setNextPulseAt(Date.now() + CADENCE_MS)
      setFlash((draft: any) => {
        draft.show = true
      })
      if (hideTimer) clearTimeout(hideTimer)
      hideTimer = setTimeout(() => {
        setFlash((draft: any) => {
          draft.show = false
        })
      }, FLASH_MS)
    }
    const pulseTimer = setInterval(pulse, CADENCE_MS)
    // First pulse immediately on load so the nag is visible without waiting 3 minutes.
    pulse()

    // Per-generation guards: the reviewed message id dedupes turns, busy prevents overlapping
    // reviews, steerTimes enforces the intervention cap so a supervisor note cannot loop.
    const reviewed = new Map<string, string>()
    const busy = new Set<string>()
    const steerTimes = new Map<string, number[]>()
    const lastAction = new Map<string, number>()
    const lastCorrection = new Map<string, { key: string; at: number }>()
    // Activity tracking (used only by scoring; no auto-nudging).
    const lastActiveAt = new Map<string, number>()
    // Periodic worker evaluation (unbounded score every 15 min of active work)
    const scoreLastAt = new Map<string, number>()
    // Latest real worker movement already covered by a score. A 15-min tick with
    // no new movement is skipped — no supervisor call, no chat note, no tokens.
    const lastScoredMoveAt = new Map<string, number>()
    const scoreBusy = new Set<string>()
    // Model the score belongs to. A score is only valid for the model that was
    // evaluated; switching models resets it to None so no score carries over.
    const scoredModel = new Map<string, string>()
    const workerModelRef = (sessionID: string): string => {
      try {
        const m: any = ctx.data.session.get(sessionID)?.model
        if (!m) return ""
        return `${m.providerID ?? ""}/${m.id ?? ""}`
      } catch {}
      return ""
    }
    // Shared sheet: every evaluation updates a running average for the evaluated
    // model (so a single great night cannot hold the top spot) and its latest
    // report card. Logged time carries over across all sessions for that model.
    const recordScoreToSheet = (
      sessionID: string,
      model: string,
      score: number,
      ratings?: Record<string, number>,
      summary?: string,
    ) => {
      if (!orcTodos || !model || !Number.isFinite(score)) return
      // Current session elapsed time; the server carries the total across all
      // sessions that used this model and adds only the new increment.
      let loggedMs = 0
      try {
        const t: any = ctx.data.session.get(sessionID)?.time
        const created = Number(t?.created)
        const updated = Number(t?.updated)
        if (Number.isFinite(created) && Number.isFinite(updated) && updated > created) loggedMs = updated - created
      } catch {}
      void (async () => {
        try {
          await orcTodos.recordScore({ model, score, sessionID, loggedMs, ratings, summary })
        } catch (error) {
          if (alive) console.warn("[orchestrator] score sheet update failed:", error)
        }
      })()
    }
    const clearEvaluation = (sessionID: string) => {
      patch(sessionID, (entry) => {
        entry.score = 0
        entry.scoreAt = 0
        entry.scoreNote = ""
      })
      scoreLastAt.delete(sessionID)
      lastScoredMoveAt.delete(sessionID)
      firstScoreDone.delete(sessionID)
    }

    // /orcflush: reset every piece of ORC runtime memory (review dedupe, steer caps,
    // live badge counters). With "all", also reset the project memory
    // files (.orcAgents.md and .orchistory) back to their bundled templates.
    const flushMemory = (opts: { all?: boolean } = {}): { cleared: string[]; error?: string } => {
      reviewed.clear()
      busy.clear()
      steerTimes.clear()
      lastAction.clear()
      lastCorrection.clear()
      lastActiveAt.clear()
      scoreLastAt.clear()
      lastScoredMoveAt.clear()
      scoreBusy.clear()
      scoredModel.clear()
      updateLive((draft: any) => {
        draft.bySession = {}
        draft.reviews = 0
        draft.interventions = 0
      })
      const cleared = ["review history", "steer caps + dedupe", "live counters"]
      let error: string | undefined
      if (opts.all) {
        try {
          const dir = currentProjectDir()
          writeFileSync(path.join(dir, ".orcAgents.md"), templateText("orcAgents.template.md", "# ORC Agent Rules\n"))
          writeFileSync(
            path.join(dir, ".orchistory"),
            templateText("orchistory.template.md", "# ORC History - persistent memory\n\n## Important notes (watch these)\n- (none yet)\n\n## Session log\n"),
          )
          cleared.push("project memory reset (.orcAgents.md, .orchistory)")
        } catch (e) {
          error = String((e as any)?.message ?? e)
        }
      }
      orcFiles = loadOrcFiles()
      return { cleared, error }
    }

    const toast = (message: string, variant: "info" | "success" | "warning" | "error" = "info") => {
      try {
        ctx.ui.toast.show({ message, variant })
      } catch {}
    }

    const patch = (sessionID: string, apply: (entry: LiveEntry) => void) => {
      updateLive((draft: any) => {
        const entry = (draft.bySession[sessionID] ??= emptyEntry())
        apply(entry)
      })
    }

    const modelOf = (): ModelRef | null => (cfg.model as ModelRef | null) ?? null

    const setModel = async (ref: ModelRef) => {
      await updateCfg((draft: any) => {
        draft.model = ref
      })
    }

    const modelsNow = async (): Promise<any[]> => {
      try {
        const location = ctx.data.location.default()
        await ctx.data.location.model.sync(location)
        return (ctx.data.location.model.list(location) ?? []) as any[]
      } catch {
        return []
      }
    }

    // Best-effort: ask the data layer to make sure this location's model registry is
    // loaded, so generate.text can resolve a model instead of answering not-found.
    const syncModels = async (): Promise<void> => {
      try {
        await ctx.data.location.model.sync(ctx.data.location.default())
      } catch {}
    }

    const resolveModel = async (text: string): Promise<ModelRef | undefined> => {
      const query = text.trim().toLowerCase()
      if (!query) return undefined
      const models = await modelsNow()
      const full = (m: any) => `${m.providerID}/${m.id}`.toLowerCase()
      const found =
        models.find((m) => full(m) === query) ??
        models.find((m) => String(m.id).toLowerCase() === query) ??
        models.find((m) => String(m.id).toLowerCase().includes(query) || String(m.name ?? "").toLowerCase().includes(query))
      return found ? { providerID: found.providerID, id: found.id, label: found.name ?? found.id } : undefined
    }

    const pickModel = async () => {
      try {
        const models = await modelsNow()
        if (!alive) return
        if (models.length === 0) {
          toast("No models available in this project", "warning")
          return
        }
        const options = models.map((m: any) => ({
          title: m.name && m.name !== m.id ? `${m.name} (${m.providerID}/${m.id})` : `${m.providerID}/${m.id}`,
          value: JSON.stringify({ providerID: m.providerID, id: m.id, label: m.name ?? m.id }),
        }))
        const picked = await ctx.ui.dialog.select({
          title: "Orchestrator supervisor model (own login)",
          placeholder: "Search models…",
          options,
        })
        if (!alive) return
        if (typeof picked !== "string" || !picked) return
        const ref = JSON.parse(picked) as ModelRef
        await setModel(ref)
        if (!alive) return
        toast(`Orchestrator model → ${ref.label ?? ref.id}`, "success")
      } catch (error) {
        if (!alive) return
        toast(`Model picker failed: ${String(error)}`, "error")
      }
    }

    const sessionOf = (sessionID: string): any => {
      try {
        return ctx.data.session.get(sessionID)
      } catch {
        return undefined
      }
    }

    const isTopLevel = (sessionID: string): boolean => {
      const session = sessionOf(sessionID)
      return !!session && !session.parentID
    }

    // Per-session on/off: supervision is ON by default for every
    // top-level session; only an explicit `false` in stored config disables one.
    const isEnabled = (sessionID: string): boolean => cfg.enabled[sessionID] !== false

    const messagesOf = async (sessionID: string): Promise<any[]> => {
      await ctx.data.session.message.sync(sessionID)
      return (ctx.data.session.message.list(sessionID) ?? []) as any[]
    }

    const renderMessage = (message: any): string => {
      if (!message) return ""
      if (message.type === "user") {
        const files = (message.files ?? []).length
        return `USER: ${clip(message.text, 1500)}${files ? ` [${files} file(s) attached]` : ""}`
      }
      if (message.type === "synthetic") return `NOTE: ${clip(message.text, 600)}`
      if (message.type === "system") return `SYSTEM: ${clip(message.text, 400)}`
      if (message.type === "shell") return `SHELL: ${clip(message.command ?? message.text, 400)}`
      if (message.type !== "assistant") return ""
      const parts = (message.content ?? [])
        .map((part: any) => {
          if (part?.type === "text") return String(part.text ?? "")
          if (part?.type !== "tool") return ""
          const state = part.state ?? {}
          const input = clip(state.input ?? state.args ?? {}, 500)
          const output =
            state.status === "error"
              ? `ERROR ${clip(state.error?.message ?? state.error ?? "unknown", 600)}`
              : (state.content ?? [])
                  .map((content: any) => (content?.type === "text" ? content.text : content?.type ? `[${content.type}]` : ""))
                  .filter(Boolean)
                  .join(" ")
          return `TOOL ${part.name ?? "?"}(${input}) -> ${clip(output || state.status || "", 600)}`
        })
        .filter(Boolean)
        .join("\n")
      const error = message.error ? ` (turn error: ${clip(message.error?.message ?? message.error, 300)})` : ""
      return `ASSISTANT [${message.model?.providerID ?? "?"}/${message.model?.id ?? "?"}]${error}:\n${clip(parts, 3000)}`
    }

    const transcriptOf = (messages: any[]): string => {
      const rendered = messages.slice(-24).map(renderMessage).filter(Boolean)
      const joined = rendered.join("\n\n")
      const tail = joined.length > MAX_TRANSCRIPT ? joined.slice(joined.length - MAX_TRANSCRIPT) : joined
      return redact(tail)
    }

    const askSupervisor = async (model: ModelRef, prompt: string): Promise<string> => {
      const api = ctx.client?.experimental?.generate ?? ctx.client?.generate
      if (!api?.text) throw new Error("generate.text is unavailable in this OpenCode build")
      const call = async (): Promise<string> => {
        const result = await withTimeout(
          api.text({ model: { providerID: model.providerID, id: model.id }, prompt }),
          SUPERVISOR_TIMEOUT_MS,
        )
        const text = typeof result === "string" ? result : (result?.text ?? result?.data?.text)
        if (typeof text !== "string" || !text.trim()) throw new Error("empty supervisor response")
        return text
      }
      // A cold or stale location answers generate with "Model not found" until its
      // model registry has loaded — warm it first; on that error, force a full
      // server-side location reload (rebuilds providers + models), then retry once.
      await syncModels()
      if (!alive) throw new Error("orchestrator unloaded")
      try {
        return await call()
      } catch (error) {
        if (!String(error).includes("Model not found")) throw error
        if (!alive) throw new Error("orchestrator unloaded")
        try {
          await ctx.client.location.reload()
        } catch {}
        await syncModels()
        if (!alive) throw new Error("orchestrator unloaded")
        await new Promise((resolve) => setTimeout(resolve, 2500))
        if (!alive) throw new Error("orchestrator unloaded")
        return await call()
      }
    }

    const note = async (sessionID: string, text: string, delivery?: "steer" | "queue") => {
      // Hard guarantee: in spectate mode ORC never talks to the worker AI.
      if (spectating()) {
        console.debug("[orchestrator] spectate mode: suppressed note:", clip(text, 120))
        return
      }
      try {
        const payload = `[ORC]:  ${text}`
        // The TUI renders ONLY a synthetic message's `description` (a one-line notice)
        // and drops synthetic messages that have none — so the visible line must ride
        // on `description` while `text` stays the payload the model reads.
        const description = clip(`${ORC_NOTICE_TAG}  ${text}`, 220)
        await ctx.client.session.synthetic(
          delivery ? { sessionID, text: payload, description, delivery } : { sessionID, text: payload, description },
        )
      } catch (error) {
        console.warn("[orchestrator] synthetic note failed:", error)
        toast(clip(text, 140), "warning")
      }
    }

    // Sessions to consider for periodic work in this window: the one open in the
    // TUI plus any session the host reports as running.
    const candidateSessionIDs = (): Set<string> => {
      const ids = new Set<string>()
      try {
        const current = currentSession()
        if (current) ids.add(current)
      } catch {}
      try {
        for (const session of ctx.data.session.list() ?? []) {
          if (!session?.id) continue
          try {
            if (ctx.data.session.status(session.id) === "running") ids.add(session.id)
          } catch {}
        }
      } catch {}
      return ids
    }

    // Real worker movement = a user message or an assistant step that used a tool.
    const latestWorkerMoveAt = (id: string): number => {
      let latest = 0
      try {
        for (const message of ctx.data.session.message.list(id) ?? []) {
          const type = message?.type
          let counts = type === "user"
          if (!counts && type === "assistant" && Array.isArray(message?.content)) {
            counts = message.content.some((part: any) => part?.type === "tool")
          }
          if (!counts) continue
          const created = Number(message?.time?.created ?? 0) || 0
          const completed = Number(message?.time?.completed ?? 0) || 0
          const t = Math.max(created, completed)
          if (t > latest) latest = t
        }
      } catch {}
      return latest
    }

    // Activity = real worker movement (user message / tool-using step) within the
    // grace window, or genuinely running. Used only to gate periodic scoring.
    const isSessionActive = (id: string, now: number): boolean => {
      let running = false
      try {
        running = ctx.data.session.status(id) === "running"
      } catch {}
      const movedAt = latestWorkerMoveAt(id)
      const recentlyMoved = movedAt > 0 && now - movedAt < IDLE_GRACE_MS
      if (running || recentlyMoved) lastActiveAt.set(id, now)
      return running || recentlyMoved || now - (lastActiveAt.get(id) ?? 0) < IDLE_GRACE_MS
    }

    // ORC evaluates the worker: unbounded score + one-line summary, every 15 minutes
    // of active work. Stored on the live badge entry (score/scoreAt/scoreNote).
    const evaluateWorker = async (sessionID: string) => {
      const model = modelOf()
      if (!model || busy.has(sessionID) || scoreBusy.has(sessionID)) return
      if (!isOwnProjectSession(sessionID)) return
      const modelAtStart = workerModelRef(sessionID)
      scoreBusy.add(sessionID)
      try {
        const messages = await messagesOf(sessionID)
        if (!alive) return
        const orc = orcPreamble()
        const todos = await todoBlock(sessionID)
        if (!alive) return
        const raw = await askSupervisor(
          model,
          `${SCORE_RULES}\n\n${orc ? `${orc}\n\n` : ""}${todos ? `${todos}\n\n` : ""}TRANSCRIPT:\n${transcriptOf(messages)}`,
        )
        if (!alive) return
        const parsed = firstJson(raw) as any
        // The category rubric is authoritative: the score is derived from the
        // ratings, not from a single number the model may round off.
        let scoreRaw = scoreFromCategories(parsed?.categories) ?? Number(parsed?.score ?? parsed?.rating ?? parsed?.value)
        // Supervisors sometimes wrap JSON in prose or use "score: 87.4" instead —
        // don't silently drop the evaluation in that case.
        if (!Number.isFinite(scoreRaw)) {
          const match = String(raw).match(/(?:score|rating)\s*[:=]\s*(\d+(?:\.\d+)?)/i)
          if (match) scoreRaw = Number(match[1])
        }
        if (!Number.isFinite(scoreRaw)) {
          if (alive) toast(`Evaluation reply had no score: ${clip(raw, 120)}`, "warning")
          return
        }
        // If the worker switched models while this evaluation was in flight,
        // discard it — it belongs to the old model, not the current one.
        if (modelAtStart && workerModelRef(sessionID) !== modelAtStart) return
        const score = Math.max(1, Math.round(scoreRaw * 10) / 10)
        const summary =
          typeof parsed?.summary === "string"
            ? parsed.summary.trim()
            : typeof parsed?.note === "string"
              ? parsed.note.trim()
              : String(raw).match(/(?:summary|reason)\s*:\s*([^\n]+)/i)?.[1]?.trim() ?? ""
        const ratings: Record<string, number> = {}
        if (parsed?.categories && typeof parsed.categories === "object") {
          for (const [category, rating] of Object.entries(parsed.categories)) {
            const n = Number(rating)
            if (category && Number.isFinite(n)) ratings[category] = n
          }
        }
        patch(sessionID, (entry) => {
          entry.score = score
          entry.scoreAt = Date.now()
          entry.scoreNote = clip(summary, 160)
        })
        if (modelAtStart) recordScoreToSheet(sessionID, modelAtStart, score, ratings, summary)
        // Chat output for the periodic evaluation (the on-demand evalReport
        // already posts its full report with the score line).
        await note(sessionID, `score — ${score} · ${clip(summary || "evaluation complete", 160)}`)
      } catch (error) {
        if (alive) console.warn("[orchestrator] worker evaluation failed:", error)
      } finally {
        scoreBusy.delete(sessionID)
      }
    }

    const firstScoreDone = new Set<string>()
    const scoreTick = () => {
      if (!alive || !modelOf()) return
      const now = Date.now()
      for (const id of candidateSessionIDs()) {
        if (!isEnabled(id) || !isTopLevel(id) || !isOwnProjectSession(id)) continue
        // New model => new evaluation. Detect the switch even while idle, and
        // wipe the old score so it can never be shown as the new model's score.
        const modelRef = workerModelRef(id)
        if (modelRef) {
          const prior = scoredModel.get(id)
          if (prior !== undefined && prior !== modelRef) clearEvaluation(id)
          scoredModel.set(id, modelRef)
        }
        const last = scoreLastAt.get(id)
        let hasTranscript = false
        try {
          hasTranscript = (ctx.data.session.message.list(id) ?? []).length > 0
        } catch {}
        // On a fresh plugin load, evaluate the open session once right away if it
        // has any transcript. Waiting for "activity" was unreliable (short work
        // bursts never lined up with a free 15s tick) and left the score at
        // "not run yet" indefinitely. After that first score, use the tested
        // scoreCadence: 15 min wall-clock, evaluated only while active (idle
        // never resets the timer, and idle never burns tokens).
        const bootScore = last === undefined && !firstScoreDone.has(id) && hasTranscript
        const active = isSessionActive(id, now)
        if (!active && !bootScore) continue
        const decision = scoreCadence({ last, now, active: true, intervalMs: SCORE_EVERY_MS })
        if (!decision.evaluate) continue
        // Consume the tick even when we skip: a quiet interval must not retry
        // every 15 seconds and burn supervisor tokens for nothing.
        scoreLastAt.set(id, decision.last ?? now)
        firstScoreDone.add(id)
        if (busy.has(id) || scoreBusy.has(id)) continue
        // Nothing new since the last report (no user message and no tool-using
        // assistant step) => no evaluation, no chat post, zero tokens.
        const moveAt = latestWorkerMoveAt(id)
        if (!bootScore && moveAt <= (lastScoredMoveAt.get(id) ?? 0)) continue
        lastScoredMoveAt.set(id, moveAt)
        void evaluateWorker(id)
      }
    }

    const review = async (sessionID: string, options: { force?: boolean } = {}) => {
      try {
        if (spectating()) {
          if (options.force) toast("Spectate mode is ON — ORC only evaluates and keeps the TODO list (/orcspectateoff to exit)", "warning")
          return
        }
        const model = modelOf()
        if (!model) {
          if (options.force) toast("No supervisor model set — /orcmodel provider/model", "warning")
          return
        }
        if (!isOwnProjectSession(sessionID)) return
        if (!options.force && !isEnabled(sessionID)) return
        if (!isTopLevel(sessionID) || busy.has(sessionID)) return
        const now = Date.now()
        if (!options.force && now - (lastAction.get(sessionID) ?? 0) < REVIEW_BACKOFF_MS) return
        const messages = await messagesOf(sessionID)
        if (!alive) return
        const lastAssistant = [...messages].reverse().find((message) => message?.type === "assistant")
        if (!lastAssistant) {
          if (options.force) toast("Nothing to review yet in this session", "warning")
          return
        }
        // Mark before the model call: a failed review must not retry the same turn forever.
        if (!options.force && reviewed.get(sessionID) === String(lastAssistant.id)) return
        reviewed.set(sessionID, String(lastAssistant.id))
        busy.add(sessionID)
        patch(sessionID, (entry) => {
          entry.state = "reviewing"
          entry.since = Date.now()
          entry.error = ""
        })
        try {
          const orc = orcPreamble()
          const todos = await todoBlock(sessionID)
          if (!alive) return
          const prompt = `${SUPERVISOR_RULES}\n\n${orc ? `${orc}\n\n` : ""}${todos ? `${todos}\n\n` : ""}TRANSCRIPT:\n${transcriptOf(messages)}`
          const raw = await askSupervisor(model, prompt)
          if (!alive) return
          // Toggled into spectate while the review was in flight: drop it.
          if (spectating()) {
            patch(sessionID, (entry) => {
              entry.state = "watching"
            })
            return
          }
          const verdict = parseVerdict(raw)
          // ORC is the sole todo owner: apply any add/checkOff operations it
          // emitted, even when the verdict itself is "ok".
          await applyTodoOps(verdict.todo, sessionID)
          const at = Date.now()
          updateLive((draft: any) => {
            draft.reviews += 1
          })
          patch(sessionID, (entry) => {
            entry.reviews += 1
            entry.verdict = verdict.verdict
            entry.message = verdict.verdict === "ok" ? "" : verdict.message
            if (verdict.note) entry.note = verdict.note
            entry.verdictAt = at
            entry.reviewedAt = at
          })
          if (verdict.verdict === "ok") {
            patch(sessionID, (entry) => {
              entry.state = "watching"
            })
            if (options.force) {
              await note(sessionID, `checked — ${verdict.note || "nothing to flag."}`)
              return
            }
            // A clean verdict is silent in the chat: no FYI status echoes — they wake the
            // Worker just to reply "Acknowledged", which is the noise loop that made the
            // supervisor itself complain. The observation is only shown for /orccheck.
            return
          }
          const times = (steerTimes.get(sessionID) ?? []).filter((time) => at - time < CAP_WINDOW_MS)
          const capped = times.length >= CAP_MAX || (times.length > 0 && at - times[times.length - 1] < MIN_STEER_MS)
          steerTimes.set(sessionID, times)
          if (capped) {
            patch(sessionID, (entry) => {
              entry.capped = true
              entry.capLeft = Math.max(0, CAP_MAX - times.length)
              entry.state = "watching"
            })
            console.warn(`[orchestrator] intervention capped for ${sessionID}: ${verdict.message}`)
            if (options.force) await note(sessionID, `(capped) ${verdict.message}`)
            return
          }
          // Never post the same correction twice in a row: the Worker replying "Acknowledged"
          // produces a new turn that gets reviewed, and without this the same note could echo.
          const correctionKey = clip(verdict.message.toLowerCase().replace(/\s+/g, " "), 200)
          const previousCorrection = lastCorrection.get(sessionID)
          if (previousCorrection && previousCorrection.key === correctionKey && at - previousCorrection.at < CORRECTION_DEDUPE_MS) {
            console.warn(`[orchestrator] duplicate correction suppressed for ${sessionID}`)
            return
          }
          lastCorrection.set(sessionID, { key: correctionKey, at })
          times.push(at)
          steerTimes.set(sessionID, times)
          lastAction.set(sessionID, at)
          const hard = verdict.verdict === "stop" || verdict.severity >= 3
          if (hard) {
            patch(sessionID, (entry) => {
              entry.state = "stopping"
            })
            try {
              await ctx.client.session.interrupt({ sessionID, resume: false })
            } catch {}
            if (!alive) return
          }
          updateLive((draft: any) => {
            draft.interventions += 1
          })
          patch(sessionID, (entry) => {
            entry.interventions += 1
            entry.capped = false
            entry.capLeft = Math.max(0, CAP_MAX - times.length)
            entry.state = "steering"
          })
          await note(sessionID, `CORRECTION — ${verdict.message}`)
          if (!alive) return
          patch(sessionID, (entry) => {
            entry.state = "watching"
          })
        } catch (error) {
          if (!alive) return
          patch(sessionID, (entry) => {
            entry.error = clip(String(error), 160)
            entry.state = "watching"
          })
          if (String(error).includes("Model not found")) {
            toast("ORC supervisor model is not resolvable — repick with /orcmodel", "error")
          }
          console.warn("[orchestrator] review failed:", error)
        } finally {
          busy.delete(sessionID)
        }
      } catch (error) {
        if (!alive) return
        patch(sessionID, (entry) => {
          entry.error = clip(String(error), 160)
          entry.state = "watching"
        })
        console.warn("[orchestrator] review crashed:", error)
      }
    }

    // /orcreport: a full report on demand. Bypasses enabled-state, dedupe, backoff and
    // the note throttle — the user explicitly asked for output right now.
    const report = async (sessionID: string) => {
      if (spectating()) {
        toast("Spectate mode is ON — status reports are disabled; use /orcevalreport", "warning")
        return
      }
      const model = modelOf()
      if (!model) {
        toast("No supervisor model set — /orcmodel provider/model", "warning")
        return
      }
      if (!isTopLevel(sessionID)) {
        toast("Reports are only available for top-level sessions", "warning")
        return
      }
      if (busy.has(sessionID)) {
        toast("A review is already running — try again in a moment", "warning")
        return
      }
      busy.add(sessionID)
      patch(sessionID, (entry) => {
        entry.state = "reviewing"
        entry.since = Date.now()
        entry.error = ""
      })
      try {
        const messages = await messagesOf(sessionID)
        if (!alive) return
        const orc = orcPreamble()
        const todos = await todoBlock(sessionID)
        if (!alive) return
        const raw = await askSupervisor(model, `${REPORT_RULES}\n\n${orc ? `${orc}\n\n` : ""}${todos ? `${todos}\n\n` : ""}TRANSCRIPT:\n${transcriptOf(messages)}`)
        if (!alive) return
        const text = String(raw)
          .replace(/^```[a-z]*\s*/i, "")
          .replace(/\s*```$/, "")
          .trim()
        if (!text) throw new Error("empty report")
        const at = Date.now()
        patch(sessionID, (entry) => {
          entry.state = "watching"
          entry.note = text.split("\n")[0] ?? ""
          entry.noteAt = at
          entry.reviewedAt = at
        })
        await note(sessionID, `report:\n${clip(text, 1500)}`)
        if (!alive) return
        // The transcript notice is one truncated line — show the whole report in a
        // dialog so it is actually readable on screen.
        try {
          await ctx.ui.dialog.alert({ title: "Orchestrator report", message: text })
        } catch {}
      } catch (error) {
        if (!alive) return
        patch(sessionID, (entry) => {
          entry.error = clip(String(error), 160)
          entry.state = "watching"
        })
        toast(`Report failed: ${String(error)}`, "error")
      } finally {
        busy.delete(sessionID)
      }
    }

    type PrivateTurn = { user: string; reply: string }

    // One private round-trip to the supervisor. The message and the session transcript
    // go to the supervisor model; nothing is injected into the Worker's transcript.
    const askOrcPrivate = async (sessionID: string, text: string, history: PrivateTurn[]): Promise<string | null> => {
      const model = modelOf()
      if (!model) {
        toast("No supervisor model set — /orcmodel provider/model", "warning")
        return null
      }
      if (busy.has(sessionID)) {
        toast("A review is already running — try again in a moment", "warning")
        return null
      }
      busy.add(sessionID)
      patch(sessionID, (entry) => {
        entry.state = "reviewing"
        entry.since = Date.now()
        entry.error = ""
      })
      try {
        const messages = await messagesOf(sessionID)
        if (!alive) return null
        const orc = orcPreamble()
        const todos = await todoBlock(sessionID)
        if (!alive) return null
        const chat = history.length
          ? `\n\nPRIVATE CHAT HISTORY (newest last; only you and the user see this):\n${history
              .slice(-8)
              .map((turn) => `USER: ${clip(turn.user, 600)}\nORC: ${clip(turn.reply, 600)}`)
              .join("\n")}`
          : ""
        const raw = await askSupervisor(
          model,
          `${DIRECT_RULES}\n\n${orc ? `${orc}\n\n` : ""}${todos ? `${todos}\n\n` : ""}TRANSCRIPT:\n${transcriptOf(messages)}${chat}\n\nUSER MESSAGE TO ORCHESTRATOR:\n${clip(text, 2000)}`,
        )
        if (!alive) return null
        const reply = String(raw)
          .replace(/^```[a-z]*\s*/i, "")
          .replace(/\s*```$/, "")
          .trim()
        patch(sessionID, (entry) => {
          entry.state = "watching"
          entry.reviewedAt = Date.now()
        })
        if (!reply) {
          toast("Orchestrator replied with nothing", "warning")
          return null
        }
        return reply
      } catch (error) {
        if (!alive) return null
        patch(sessionID, (entry) => {
          entry.error = clip(String(error), 160)
          entry.state = "watching"
        })
        toast(`Message to orchestrator failed: ${String(error)}`, "error")
        return null
      } finally {
        busy.delete(sessionID)
      }
    }

    // /orcmsg <msg> (alias /om) and /orcchat: private back-and-forth with the supervisor.
    // ORC's reply is shown above the input in the same modal, so you reply right there.
    // Esc or an empty submit closes the chat; nothing from this chat enters the transcript.
    const privateChat = async (sessionID: string, initial?: string) => {
      if (spectating()) {
        toast("Spectate mode is ON — ORC does not chat or give advice (/orcspectateoff to exit)", "warning")
        return
      }
      if (!modelOf()) {
        toast("No supervisor model set — /orcmodel provider/model", "warning")
        return
      }
      const history: PrivateTurn[] = []
      let pending = initial?.trim() ?? ""
      let lastReply = ""
      while (alive) {
        if (!pending) {
          const description = lastReply
            ? `${ORC_NOTICE_TAG}  ${clip(lastReply, 600)}`
            : "Private chat with your supervisor — nothing here enters the session transcript. Enter sends · Esc closes."
          let answer: string | undefined
          try {
            answer = await ctx.ui.dialog.prompt({
              title: lastReply ? `ORC · ${shortName(modelOf(), "supervisor")}` : "ORC private chat",
              description,
              placeholder: lastReply ? "Reply to ORC (empty or Esc ends the chat)" : "Message to ORC (Esc to close)",
            })
          } catch (error) {
            if (!alive) return
            toast(`ORC chat failed: ${String(error)}`, "error")
            return
          }
          if (!alive) return
          if (answer === undefined) return
          const trimmed = answer.trim()
          if (!trimmed) return
          pending = trimmed
        }
        const userText = pending
        pending = ""
        toast("ORC is thinking…", "info")
        const reply = await askOrcPrivate(sessionID, userText, history)
        if (!alive) return
        if (!reply) return
        history.push({ user: userText, reply })
        lastReply = reply
      }
    }

    // Private pane for /orcevalreport: shows the full evaluation above the input;
    // any reply continues as a normal private chat with the supervisor.
    const openEvalReportChat = async (sessionID: string, report: string) => {
      const history: PrivateTurn[] = []
      let lastReply = report
      while (alive) {
        let answer: string | undefined
        try {
          answer = await ctx.ui.dialog.prompt({
            title: `ORC · eval report · ${shortName(modelOf(), "supervisor")}`,
            description: clip(lastReply, 1500),
            placeholder: "Reply to ORC (empty or Esc ends the chat)",
          })
        } catch (error) {
          if (!alive) return
          toast(`ORC eval chat failed: ${String(error)}`, "error")
          return
        }
        if (!alive) return
        if (answer === undefined) return
        const trimmed = answer.trim()
        if (!trimmed) return
        toast("ORC is thinking…", "info")
        const reply = await askOrcPrivate(sessionID, trimmed, history)
        if (!alive) return
        if (!reply) return
        history.push({ user: trimmed, reply })
        lastReply = reply
      }
    }

    // /orcevalreport: detailed evaluation of the worker (score + why + praise + discourse)
    // posted to the chat as an ORC notice AND opened in the private replyable pane.
    const evalReport = async (sessionID: string) => {
      const model = modelOf()
      if (!model) {
        toast("No supervisor model set — /orcmodel provider/model", "warning")
        return
      }
      if (busy.has(sessionID)) {
        toast("A review is already running — try again in a moment", "warning")
        return
      }
      const modelAtStart = workerModelRef(sessionID)
      busy.add(sessionID)
      patch(sessionID, (entry) => {
        entry.state = "reviewing"
        entry.since = Date.now()
        entry.error = ""
      })
      try {
        const messages = await messagesOf(sessionID)
        if (!alive) return
        const orc = orcPreamble()
        const todos = await todoBlock(sessionID)
        if (!alive) return
        const raw = await askSupervisor(
          model,
          `${EVAL_REPORT_RULES}\n\n${orc ? `${orc}\n\n` : ""}${todos ? `${todos}\n\n` : ""}TRANSCRIPT:\n${transcriptOf(messages)}`,
        )
        if (!alive) return
        const report = String(raw)
          .replace(/^```[a-z]*\s*/i, "")
          .replace(/\s*```$/, "")
          .trim()
        if (!report) throw new Error("empty eval report")
        const scoreMatch = report.match(/SCORE:\s*(\d+(?:\.\d+)?)/i) || report.match(/\b(\d+(?:\.\d+)?)\s*\/\s*100\b/i)
        const ratings: Record<string, number> = {}
        const breakdown = report.match(/BREAKDOWN:\s*([^\n]+)/i)?.[1] ?? ""
        for (const part of breakdown.split(",")) {
          const entry = part.trim().match(/^([a-z_]+)\s*:?\s*(\d+(?:\.\d+)?)$/i)
          if (entry) ratings[entry[1]] = Number(entry[2])
        }
        const rubricScore = scoreFromCategories(ratings)
        const reported = Number(scoreMatch?.[1])
        const score = rubricScore ?? (Number.isFinite(reported) ? reported : NaN)
        if (Number.isFinite(score) && score > 0 && (!modelAtStart || workerModelRef(sessionID) === modelAtStart)) {
          const normalized = Math.max(1, Math.round(score * 10) / 10)
          const whyLine = report.match(/WHY:\s*([^\n]+)/i)?.[1] ?? ""
          patch(sessionID, (entry) => {
            entry.score = normalized
            entry.scoreAt = Date.now()
            entry.scoreNote = clip(whyLine || report.split("\n").find((line) => line.trim() && !/^SCORE:/i.test(line)) || "", 160)
          })
          scoreLastAt.set(sessionID, Date.now())
          lastScoredMoveAt.set(sessionID, latestWorkerMoveAt(sessionID))
          if (modelAtStart) recordScoreToSheet(sessionID, modelAtStart, normalized, ratings, whyLine || "eval report")
        }
        patch(sessionID, (entry) => {
          entry.state = "watching"
          entry.reviewedAt = Date.now()
        })
        const headline = Number.isFinite(score) && score > 0 ? `SCORE ${Math.round(score * 10) / 10}` : "eval report"
        if (spectating()) {
          // Silent observer: show the report to the USER only. No chat injection
          // (that would talk to the worker AI) and no interactive AI chat pane.
          let file = ""
          try {
            file = openHtmlPage(".orcEvalReport.html", `ORC eval report — ${headline}`, `<pre>${escapeHtml(report)}</pre>`)
          } catch {}
          await ctx.ui.dialog.alert({ title: `ORC eval report — ${headline}`, message: report })
          toast(file ? `Eval report opened in browser: ${file}` : "Eval report shown", "success")
          return
        }
        // 1) chat channel: ORC notice (worker sees the full payload, user the notice line)
        await note(sessionID, `eval report — ${headline}\n${report}`)
        if (!alive) return
        // 2) private message pane: full report above a reply input; replies stay private
        void openEvalReportChat(sessionID, report)
      } catch (error) {
        if (!alive) return
        patch(sessionID, (entry) => {
          entry.error = clip(String(error), 160)
          entry.state = "watching"
        })
        toast(`Eval report failed: ${String(error)}`, "error")
      } finally {
        busy.delete(sessionID)
      }
    }

    const onExecutionEvent = (event: any) => {
      if (event?.data?.reason === "shutdown") return
      const sessionID = event?.data?.sessionID
      if (!sessionID) return
      // The shared server emits execution events for every project; only review sessions
      // that belong to this TUI window's project.
      if (!isOwnProjectSession(sessionID, event)) return
      void review(sessionID)
    }
    const offs = [
      ctx.data.on("session.execution.succeeded", onExecutionEvent),
      ctx.data.on("session.execution.failed", onExecutionEvent),
      ctx.data.on("session.execution.interrupted", onExecutionEvent),
    ]

    const currentSession = (): string | undefined => {
      const route = ctx.ui.router.current()
      return route?.type === "session" ? route.sessionID : undefined
    }

    const showHelp = () => {
      const text = [
          "/orcon — reload the plugin from source (code changes take effect)",
          "/orcoff — completely unload the plugin",
          "/orcmodel [provider/model] - pick the supervisor model (own login); no argument opens the picker",
          "/orcflush [all] - flush ORC memory (review history, steer caps, live counters; 'all' also resets .orcAgents.md and .orchistory to templates)",
          "/orccheck - review this session right now",
          "/orcreport — full status report from the supervisor, posted to the chat",
          "/orcevalreport — detailed worker evaluation (unbounded score, why, praise, discourse) posted to chat and opened in the private ORC pane",
          "/showscore (aliases /orcscores, /orcshowscore) — shared running-average sheet in chat, modal and browser page, highest average first",
          "/orcshowcata — list all 35 rubric categories and the current model's report card (chat + browser page)",
          "/scorereset — clear the shared score sheet (user-only slash command; not available to the worker)",
          "/orcmsg <msg> (alias /om) — message the supervisor; reply appears in a popup you can reply from",
          "/orcchat — private back-and-forth chat modal with the supervisor",
          "/orcstatus — summary of the current state",
          "/orcspectate — enter spectate mode: ORC only runs evaluation reports and the TODO list; no reviews, advice, or messages to the AI",
          "/orcspectateoff — exit spectate mode and restore normal supervision",
          "/orctodoon — ORC takes sole control of TODOs (hides built-in todowrite, shows ORC list in right pane)",
          "/orctodooff — restore the built-in todo tool and hide ORC's list",
          "/regorc — enter your access token",
          "/orchelp — full help in chat and a browser page (no cut-off)",
          "",
          "ORC is the ONLY one in charge of TODOs. The main AI must route todo requests through orcaddtodo / orccheckofftodo, never the built-in todowrite.",
          "",
          "After each turn the supervisor model reads the recent chat and only speaks up when something is wrong. It never blocks you: any supervisor error is ignored.",
          `ORC scores the worker every 15 minutes of active work on a ${SCORE_CATEGORIES.length}-category weighted rubric (each rated 1-20; above 20 only for exceptional work) so scores are fine-grained and unique. The latest evaluation is shown on the badge/sidebar and posted to chat as '[ORC]: score — N'. The shared sheet (~/.orcScores.md) ranks models by their RUNNING AVERAGE across all evaluations, so a single good night cannot hold the top spot; it also keeps the single peak, total time logged per model, and the latest report card. /showscore lists 'N. [average] Model ( time logged: Xhr Ymin )' highest average first; /orcshowcata lists the rubric plus that model's latest category ratings; /scorereset (user only) clears it all.`,
          "SPECTATE MODE (/orcspectate ON · /orcspectateoff OFF): ORC is a silent observer — it only runs evaluation reports/scores and the TODO list. No reviews, corrections, steers, status reports, private chat, code advice, or chat messages to the AI; evaluation reports are shown privately to you (modal + browser page). The badge shows a ◉ SPECTATE ON banner while active.",
      ].join("\n")
      try {
        const file = openHtmlPage(".orcHelp.html", "Orchestrator supervisor — help", `<pre>${escapeHtml(text)}</pre>`)
        toast(`Full help opened in browser: ${file}`, "success")
      } catch (error) {
        toast(`Could not open help page: ${String(error)}`, "error")
        ctx.ui.dialog.alert({ title: "Orchestrator supervisor", message: text })
      }
      const sessionID = currentSession()
      if (sessionID) void note(sessionID, text)
    }

    // Shared best-per-model score sheet: /showscore posts it to chat as an ORC
    // notice AND opens a modal with the same top-to-bottom list.
    const showScoreSheet = async (sessionID: string) => {
      if (!orcTodos) {
        toast("ORC score sheet is not available", "warning")
        return
      }
      try {
        const result: any = await orcTodos.scores({})
        const rows: any[] = Array.isArray(result?.rows) ? result.rows : []
        // Back-fill legacy rows that predate carried-over logged time.
        const loggedFallback = (model: string): number => {
          let ms = 0
          try {
            for (const s of ctx.data.session.list() ?? []) {
              const m: any = (s as any)?.model
              if (!m || `${m.providerID ?? ""}/${m.id ?? ""}` !== model) continue
              const t: any = (s as any)?.time
              const created = Number(t?.created)
              const updated = Number(t?.updated)
              if (Number.isFinite(created) && Number.isFinite(updated) && updated > created) ms += updated - created
            }
          } catch {}
          return ms
        }
        const sheetRows = rows.map((row, index) => {
          const model = String(row?.model ?? "")
          const stored = Number(row?.loggedMs)
          const logged = Number.isFinite(stored) && stored > 0 ? stored : loggedFallback(model)
          return { ...row, model, logged, index }
        })
        const lines = sheetRows.length
          ? sheetRows.map((row) => `${row.index + 1}. [${row.score}] ${modelTitle(row.model)} ( time logged: ${formatLoggedTime(row.logged)} )`)
          : ["none yet — run /orcevalreport to score the worker"]
        await note(sessionID, `score sheet (top to bottom): ${lines.join(" | ")}`)
        await ctx.ui.dialog.alert({
          title: "ORC score sheet — running average per model",
          message: ["Top = highest average across all evaluations. Also posted to chat and browser.", "", ...lines].join("\n"),
        })
        const sheetTable = sheetRows
          .map(
            (row) =>
              `<tr><td>${row.index + 1}</td><td><code>${escapeHtml(row.model)}</code></td><td>${escapeHtml(row.score)}</td><td>${escapeHtml(row.best)}</td><td>${escapeHtml(row.samples)}</td><td>${escapeHtml(formatLoggedTime(row.logged))}</td><td>${escapeHtml(new Date(Number(row.at) || Date.now()).toISOString())}</td><td>${escapeHtml(row.summary ?? "")}</td></tr>`,
          )
          .join("\n")
        const bodyHtml = [
          '<p class="note">Models ranked by running average across all evaluations, highest first. A single exceptional night does not hold the top spot; later weaker reports pull the average down. Time logged carries over across every session that used the model.</p>',
          `<table><thead><tr><th>#</th><th>Model</th><th>Avg score</th><th>Best</th><th>Reports</th><th>Time logged</th><th>Last report</th><th>Latest summary</th></tr></thead><tbody>${sheetTable || '<tr><td colspan="8">none yet — run /orcevalreport</td></tr>'}</tbody></table>`,
        ].join("\n")
        const file = openHtmlPage(".orcScores.html", "ORC shared score sheet", bodyHtml)
        toast(`Score sheet opened in browser: ${file}`, "success")
      } catch (error) {
        toast(`Score sheet failed: ${String(error)}`, "error")
      }
    }

    // /orcshowcata: the full rubric plus the evaluated model's most recent
    // report card (latest category ratings) from the shared sheet.
    const showCategories = async (sessionID: string) => {
      if (!orcTodos) {
        toast("ORC score sheet is not available", "warning")
        return
      }
      try {
        const result: any = await orcTodos.scores({})
        const rows: any[] = Array.isArray(result?.rows) ? result.rows : []
        const ref = workerModelRef(sessionID)
        const row = rows.find((r) => String(r?.model ?? "") === ref) ?? rows[0]
        const ratings = row?.ratings && typeof row.ratings === "object" ? row.ratings : {}
        const cardHeader = row
          ? `${modelTitle(String(row.model))} — average ${row.score} over ${row.samples} report(s), peak ${row.best}, last report ${new Date(Number(row.at) || Date.now()).toISOString()}`
          : "no report card yet — run /orcevalreport"
        // Short chat line; the full 35-row table goes to the browser page so
        // nothing is clipped by the TUI dialog height.
        await note(
          sessionID,
          `orcshowcata — ${SCORE_CATEGORIES.length} categories: ${SCORE_CATEGORIES.map(([key, weight]) => `${key}(${weight})`).join(", ")} · ${cardHeader}`,
        )
        const tableRows = SCORE_CATEGORIES.map(([key, weight, desc], index) => {
          const rating = Number(ratings[key])
          const has = Number.isFinite(rating)
          const [r, g, b] = ratingRgb(has ? rating : 1)
          const solid = has ? `rgb(${r},${g},${b})` : "#777"
          const faint = has ? `rgba(${r},${g},${b},0.16)` : "transparent"
          const shown = has ? `${rating}/20` : "—"
          return `<tr style="border-left:4px solid ${solid}"><td>${index + 1}</td><td><code>${escapeHtml(key)}</code></td><td>${weight}</td><td>${escapeHtml(desc)}</td><td style="color:${solid};background:${faint};font-weight:bold">${escapeHtml(shown)}</td></tr>`
        }).join("\n")
        const bodyHtml = [
          `<p class="note">${escapeHtml(cardHeader)}</p>`,
          '<p class="note">Rating color: <span style="color:rgb(220,60,60);font-weight:bold">red = lowest (1)</span> → <span style="color:rgb(60,120,240);font-weight:bold">blue = highest (20+)</span>. Unrated rows are grey.</p>',
          row?.summary ? `<h2>Latest summary</h2><p>${escapeHtml(row.summary)}</p>` : "",
          "<h2>Rubric — each category rated 1-20 (above 20 only for exceptional work)</h2>",
          `<table><thead><tr><th>#</th><th>Category</th><th>Weight</th><th>What it measures</th><th>Latest rating</th></tr></thead><tbody>${tableRows}</tbody></table>`,
        ].join("\n")
        const file = openHtmlPage(".orcShowCata.html", "ORC categories & report card", bodyHtml)
        toast(`Rubric opened in browser: ${file}`, "success")
      } catch (error) {
        toast(`Category list failed: ${String(error)}`, "error")
      }
    }

    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "orchestrator.model",
          title: "Orchestrator: pick supervisor model",
          group: "Orchestrator",
          palette: true,
          slash: { name: "orcmodel", arguments: true },
          run: (input?: string) => {
            const query = (input ?? "").replace(/^\/?orcmodel\s*/i, "").trim()
            if (!query) {
              void pickModel()
              return
            }
            void (async () => {
              const ref = await resolveModel(query)
              if (!alive) return
              if (!ref) {
                toast(`No model matching '${query}' — usage: /orcmodel provider/model`, "warning")
                return
              }
              await setModel(ref)
              if (!alive) return
              toast(`Orchestrator model → ${ref.providerID}/${ref.id} (${ref.label ?? ref.id})`, "success")
            })()
          },
        },
        {
          id: "orchestrator.flush",
          title: "Orchestrator: flush memory",
          group: "Orchestrator",
          palette: true,
          slash: { name: "orcflush", arguments: true },
          run: (input?: string) => {
            const arg = (input ?? "").replace(/^\/?orcflush\s*/i, "").trim().toLowerCase()
            const all = arg === "all" || arg === "--all" || arg === "hard"
            const result = flushMemory({ all })
            if (result.error) {
              toast(`ORC memory flushed (${result.cleared.join(", ")}) - project memory error: ${result.error}`, "warning")
              return
            }
            toast(`ORC memory flushed - ${result.cleared.join(", ")}`, "success")
          },
        },
        {
          id: "orchestrator.check",
          title: "Orchestrator: review this session now",
          group: "Orchestrator",
          palette: true,
          slash: { name: "orccheck" },
          run: () => {
            const sessionID = currentSession()
            if (!sessionID) {
              toast("Open a session first", "warning")
              return
            }
            if (spectating()) {
              toast("Spectate mode is ON — reviews and advice are disabled (/orcspectateoff to exit)", "warning")
              return
            }
            void review(sessionID, { force: true })
          },
        },
        {
          id: "orchestrator.report",
          title: "Orchestrator: full status report now",
          group: "Orchestrator",
          palette: true,
          slash: { name: "orcreport" },
          run: () => {
            const sessionID = currentSession()
            if (!sessionID) {
              toast("Open a session first", "warning")
              return
            }
            if (spectating()) {
              toast("Spectate mode is ON — status reports are disabled; use /orcevalreport", "warning")
              return
            }
            toast("Orchestrator is writing a report…", "info")
            void report(sessionID)
          },
        },
        {
          id: "orchestrator.evalreport",
          title: "Orchestrator: evaluation report now (score, why, praise, discourse)",
          group: "Orchestrator",
          palette: true,
          slash: { name: "orcevalreport" },
          run: () => {
            const sessionID = currentSession()
            if (!sessionID) {
              toast("Open a session first", "warning")
              return
            }
            if (!modelOf()) {
              toast("No supervisor model set — /orcmodel provider/model", "warning")
              return
            }
            toast("Orchestrator is evaluating the worker…", "info")
            void evalReport(sessionID)
          },
        },
        {
          id: "orchestrator.showscore",
          title: "Orchestrator: show shared worker score sheet (/showscore)",
          group: "Orchestrator",
          palette: true,
          slash: { name: "showscore", aliases: ["orcscores", "orcshowscore"] },
          run: () => {
            const sessionID = currentSession()
            if (!sessionID) {
              toast("Open a session first", "warning")
              return
            }
            void showScoreSheet(sessionID)
          },
        },
        {
          id: "orchestrator.showcata",
          title: "Orchestrator: list rubric categories and the model's recent report card (/orcshowcata)",
          group: "Orchestrator",
          palette: true,
          slash: { name: "orcshowcata" },
          run: () => {
            const sessionID = currentSession()
            if (!sessionID) {
              toast("Open a session first", "warning")
              return
            }
            void showCategories(sessionID)
          },
        },
        {
          id: "orchestrator.scorereset",
          title: "Orchestrator: reset the shared score sheet (/scorereset, user only)",
          group: "Orchestrator",
          palette: true,
          slash: { name: "scorereset" },
          run: () => {
            if (!orcTodos) {
              toast("ORC score sheet is not available", "warning")
              return
            }
            void (async () => {
              try {
                await orcTodos.resetScores({})
                const sessionID = currentSession()
                if (sessionID) await note(sessionID, "score sheet reset — all model scores and logged time cleared")
                toast("Score sheet reset", "success")
              } catch (error) {
                toast(`Score reset failed: ${String(error)}`, "error")
              }
            })()
          },
        },
        {
          id: "orchestrator.msg",
          title: "Orchestrator: send a message to the supervisor (/orcmsg or /om)",
          group: "Orchestrator",
          palette: true,
          slash: { name: "orcmsg", aliases: ["om"], arguments: true },
          run: (input?: string) => {
            const sessionID = currentSession()
            if (!sessionID) {
              toast("Open a session first", "warning")
              return
            }
            if (spectating()) {
              toast("Spectate mode is ON — ORC does not chat or give advice (/orcspectateoff to exit)", "warning")
              return
            }
            const text = (input ?? "").replace(/^\/(?:orcmsg|om)\s+/i, "").trim()
            if (!text) {
              toast("Usage: /orcmsg <message> (alias /om) — or /orcchat for back-and-forth", "warning")
              return
            }
            toast("Message sent to orchestrator…", "info")
            void privateChat(sessionID, text)
          },
        },
        {
          id: "orchestrator.chat",
          title: "Orchestrator: private chat with the supervisor",
          group: "Orchestrator",
          palette: true,
          slash: { name: "orcchat" },
          run: () => {
            const sessionID = currentSession()
            if (!sessionID) {
              toast("Open a session first", "warning")
              return
            }
            if (spectating()) {
              toast("Spectate mode is ON — ORC does not chat or give advice (/orcspectateoff to exit)", "warning")
              return
            }
            void privateChat(sessionID)
          },
        },
        {
          id: "orchestrator.register",
          title: "Orchestrator: register access token",
          group: "Orchestrator",
          palette: true,
          slash: { name: "regorc", arguments: true },
          run: (input?: string) => {
            const inline = (input ?? "").replace(/^\/?regorc\s*/i, "").trim()
            if (inline) {
              if (!checkShape(inline)) {
                toast("Access token: bad format — expected three dash-separated alphanumeric segments", "warning")
                return
              }
              void (async () => {
                try {
                  await updateVault((draft: any) => {
                    draft.key = inline
                  })
                  if (!alive) return
                  toast("ORC registered — thanks for supporting the author!", "success")
                } catch (error) {
                  if (!alive) return
                  toast(`Token entry failed: ${String(error)} — retry /regorc`, "error")
                }
              })()
              return
            }
            void (async () => {
              try {
                const raw = await ctx.ui.dialog.prompt({
                  title: "Register ORC",
                  description: "Enter the key you received after buying the author a coffee.",
                  placeholder: "xxxx-xxxx-xxxx",
                })
                if (!alive) return
                if (raw === undefined) return
                const cleaned = raw.trim()
                if (!checkShape(cleaned)) {
                  toast("Access token: bad format — expected three dash-separated alphanumeric segments", "warning")
                  return
                }
                await updateVault((draft: any) => {
                  draft.key = cleaned
                })
                if (!alive) return
                toast("ORC registered — thanks for supporting the author!", "success")
              } catch (error) {
                if (!alive) return
                toast(`Token entry failed: ${String(error)} — retry /regorc`, "error")
              }
            })()
          },
        },
        {
          id: "orchestrator.status",
          title: "Orchestrator: show status",
          group: "Orchestrator",
          palette: true,
          slash: { name: "orcstatus" },
          run: () => {
            const sessionID = currentSession()
            const entry = sessionID ? ((live.bySession[sessionID] ?? emptyEntry()) as LiveEntry) : emptyEntry()
            toast(
              `ORC ${sessionID && isEnabled(sessionID) ? "ON" : "OFF"}${spectating() ? " · SPECTATE ON (eval + TODO only)" : ""} · ${shortName(modelOf(), "no model")} · rev ${entry.reviews} · steer ${entry.interventions} · last ${entry.verdict ?? "none"}${entry.score > 0 ? ` · score ${entry.score}` : ""}`,
              "info",
            )
          },
        },
        {
          id: "orchestrator.spectate",
          title: "Orchestrator: enter spectate mode — silent observer (eval reports + TODO list only)",
          group: "Orchestrator",
          palette: true,
          slash: { name: "orcspectate" },
          run: () => {
            void (async () => {
              try {
                await updateCfg((draft: any) => {
                  draft.spectate = true
                })
                if (!alive) return
                // Clear any stale verdict/advice from the badge.
                updateLive((draft: any) => {
                  for (const entry of Object.values(draft.bySession ?? {}) as any[]) {
                    entry.state = "watching"
                    entry.message = ""
                    entry.verdict = null
                  }
                })
                toast("ORC spectate mode ON — evaluation reports + TODO list only; no reviews, advice, or messages to the AI", "success")
              } catch (error) {
                toast(`Spectate toggle failed: ${String(error)}`, "error")
              }
            })()
          },
        },
        {
          id: "orchestrator.spectateoff",
          title: "Orchestrator: exit spectate mode — restore normal supervision",
          group: "Orchestrator",
          palette: true,
          slash: { name: "orcspectateoff" },
          run: () => {
            void (async () => {
              try {
                await updateCfg((draft: any) => {
                  draft.spectate = false
                })
                if (!alive) return
                toast("ORC spectate mode OFF — normal reviews and advice restored", "success")
              } catch (error) {
                toast(`Spectate toggle failed: ${String(error)}`, "error")
              }
            })()
          },
        },
        {
          id: "orchestrator.todo.on",
          title: "Orchestrator: ORC takes control of TODOs",
          group: "Orchestrator",
          palette: true,
          slash: { name: "orctodoon" },
          run: () => {
            if (!orcTodos) {
              toast("ORC todo server part is not available", "warning")
              return
            }
            void (async () => {
              try {
                await orcTodos.setEnabled({ enabled: true })
                if (!alive) return
                setTodoEnabled(true)
                applyTodoView(true)
                await refreshTodos()
                toast("ORC is now the only TODO owner — built-in todowrite disabled", "success")
              } catch (error) {
                if (!alive) return
                toast(`Could not enable ORC todos: ${String(error)}`, "error")
              }
            })()
          },
        },
        {
          id: "orchestrator.todo.off",
          title: "Orchestrator: restore the built-in todo list",
          group: "Orchestrator",
          palette: true,
          slash: { name: "orctodooff" },
          run: () => {
            if (!orcTodos) {
              toast("ORC todo server part is not available", "warning")
              return
            }
            void (async () => {
              try {
                await orcTodos.setEnabled({ enabled: false })
                if (!alive) return
                setTodoEnabled(false)
                applyTodoView(false)
                toast("Built-in todowrite restored — ORC todo list hidden", "success")
              } catch (error) {
                if (!alive) return
                toast(`Could not disable ORC todos: ${String(error)}`, "error")
              }
            })()
          },
        },
        {
          id: "orchestrator.help",
          title: "Orchestrator: help",
          group: "Orchestrator",
          palette: true,
          slash: { name: "orchelp" },
          run: () => void showHelp(),
        },
      ],
    }))

    function Badge(props: { sessionID: string }) {
      const [now, setNow] = createSignal(Date.now())
      const timer = setInterval(() => setNow(Date.now()), 1000)
      onCleanup(() => clearInterval(timer))

      const entry = (): LiveEntry => ((live.bySession[props.sessionID] ?? emptyEntry()) as LiveEntry)
      const on = () => isEnabled(props.sessionID)
      const model = () => modelOf()
      const session = () => sessionOf(props.sessionID)
      const topLevel = () => {
        const current = session()
        return !!current && !current.parentID
      }
      const cost = () => Number(session()?.cost ?? 0)
      const tokens = () => {
        const usage = session()?.tokens ?? {}
        return (usage.input ?? 0) + (usage.output ?? 0) + (usage.reasoning ?? 0)
      }
      const mainStatus = () => {
        void now()
        try {
          return ctx.data.session.status(props.sessionID)
        } catch {
          return "?"
        }
      }
      const age = (at?: number) => {
        if (!at) return ""
        const seconds = Math.max(0, Math.floor((now() - at) / 1000))
        return seconds < 60 ? `${seconds}s ago` : `${Math.floor(seconds / 60)}m ago`
      }
      const stateText = () => {
        const current = entry()
        if (!on()) return "off"
        if (current.state === "reviewing") return `reviewing… ${Math.max(0, Math.floor((now() - (current.since || now())) / 1000))}s`
        if (current.state === "steering") return "steering"
        if (current.state === "stopping") return "stopping"
        return "watching"
      }
      const bannerColor = () => {
        const current = entry()
        if (!on()) return OFF_RGBA
        if (current.state === "stopping") return STOP_RGBA
        return ON_RGBA
      }
      const verdictGlyph = () => {
        const verdict = entry().verdict
        if (verdict === "ok") return "✓ ok"
        if (verdict === "steer") return "⚑ steer"
        if (verdict === "stop") return "⛔ stop"
        return "· no verdict"
      }
      const verdictColor = () => {
        const verdict = entry().verdict
        if (verdict === "ok") return OK_RGBA
        if (verdict === "steer") return STEER_RGBA
        if (verdict === "stop") return STOP_RGBA
        return DIM_RGBA
      }
      // Worker evaluation score colour: green >= 80, amber >= 60, red below.
      const scoreColor = () => {
        const score = entry().score
        if (score >= 80) return OK_RGBA
        if (score >= 60) return HILITE_RGBA
        return STOP_RGBA
      }
      const nagCountdown = () => {
        // Subscribe to both signals: `now` re-runs this every second, and
        // `nextPulseAt` re-runs it immediately when a pulse reschedules the nag.
        void now()
        const target = nextPulseAt()
        if (!target) return ""
        const total = Math.max(0, Math.ceil((target - Date.now()) / 1000))
        const minutes = Math.floor(total / 60)
        const seconds = total % 60
        return `${minutes}:${String(seconds).padStart(2, "0")}`
      }

      return (
        <box flexDirection="column">
          {flash.show && !checkShape(vault.key ?? "") ? (
            <box width="100%" flexDirection="row" justifyContent="center" backgroundColor={HILITE_RGBA}>
              <text>
                <span style={{ bg: HILITE_RGBA, fg: INK_RGBA, bold: true }}>
                  {` ☕ Support ORC plugin by buying author a coffee! ${SUPPORT_URL} -- Support me to remove the nag. Thank you `}
                </span>
              </text>
            </box>
          ) : null}
          {on() && topLevel() ? (
            <box width="100%" flexDirection="row" justifyContent="center" backgroundColor={spectating() ? HILITE_RGBA : bannerColor()}>
              <text>
                <span style={{ bg: spectating() ? HILITE_RGBA : bannerColor(), fg: on() || entry().state === "stopping" ? INK_RGBA : ORC_RGBA, bold: true }}>
                  {spectating()
                    ? `── ◉ ORC SPECTATE ON · ${shortName(model(), "no supervisor model")} · eval + TODO only ── `
                    : `── ⚑ ORC ON · ${shortName(model(), "no supervisor model")} · ${stateText()} ── `}
                  {spectating() ? (
                    <span onMouseDown={() => ctx.keymap.dispatch("orchestrator.spectateoff")}>/orcspectateoff</span>
                  ) : (
                    <span onMouseDown={() => ctx.keymap.dispatch("orchestrator.off")}>/orcoff</span>
                  )}
                  <span onMouseDown={() => void pickModel()}> · /orcmodel</span>
                  <span onMouseDown={() => void showHelp()}> · /orchelp</span>
                  {!checkShape(vault.key ?? "") ? (
                    <span style={{ bg: spectating() ? HILITE_RGBA : bannerColor(), fg: INK_RGBA, bold: true }}>{` · [ nag ${nagCountdown()} ]`}</span>
                  ) : null}
                </span>
              </text>
            </box>
          ) : null}
          {on() && topLevel() && spectating() ? (
            <text>
              <span style={{ fg: HILITE_RGBA, bold: true }}>{`  ◉ SPECTATE — silent observer: evaluation reports + TODO list only · no reviews, advice or messages to the AI · `}</span>
              <span onMouseDown={() => ctx.keymap.dispatch("orchestrator.spectateoff")}>{`/orcspectateoff`}</span>
              <span style={{ fg: ORC_RGBA }}>{` · main ${mainStatus()}`}</span>
            </text>
          ) : null}
          {on() && topLevel() && !spectating() ? (
            <text>
              <span style={{ fg: ORC_RGBA }}>
                {`  rev ${entry().reviews}${entry().reviewedAt ? ` · reviewed ${age(entry().reviewedAt)}` : ""} · steer ${entry().interventions} · `}
              </span>
              <span style={{ fg: verdictColor() }}>{`${verdictGlyph()} ${age(entry().verdictAt)}`}</span>
              <span style={{ fg: ORC_RGBA }}>
                {` · ${entry().capLeft}/${CAP_MAX} cap${entry().capped ? " (capped)" : ""} · $${cost().toFixed(2)} · ${compact(tokens())} tok · main ${mainStatus()}`}
              </span>
            </text>
          ) : null}
          {on() && topLevel() && entry().score > 0 ? (
            <text>
              <span style={{ fg: scoreColor(), bold: true }}>{`  ★ score ${entry().score}`}</span>
              <span style={{ fg: DIM_RGBA }}>
                {` · ${age(entry().scoreAt)}${entry().scoreNote ? ` · ${clip(entry().scoreNote, 90)}` : ""}`}
              </span>
            </text>
          ) : null}
          {on() && topLevel() && entry().score <= 0 ? (
            <text>
              <span style={{ fg: DIM_RGBA }}>{`  ★ score — pending · 15m of work or /orcevalreport`}</span>
            </text>
          ) : null}
          {on() && topLevel() && !spectating() && entry().message ? (
            <text>
              <span style={{ fg: entry().verdict === "stop" ? STOP_RGBA : STEER_RGBA }}>
                {`  ⚑ ${clip(entry().message, 140)}`}
              </span>
            </text>
          ) : null}
          {on() && topLevel() && entry().error ? (
            <text>
              <span style={{ fg: STOP_RGBA }}>{`  ✖ ${clip(entry().error, 120)}`}</span>
            </text>
          ) : null}
        </box>
      )
    }

    // ORC's authoritative todo list. Appended to the right sidebar: the
    // original layout is untouched and the block falls where the host places it.
    // When the list outgrows TODO_VIEW_ROWS the block scrolls inside its own
    // scrollbox and auto-follows the active (first open) task.
    const TODO_VIEW_ROWS = 16
    function OrcTodoSidebar(props: { items: any[]; sessionID?: string }) {
      const ago = (at?: number): string => {
        if (!at) return ""
        const seconds = Math.max(0, Math.floor((Date.now() - at) / 1000))
        if (seconds < 60) return `${seconds}s`
        const minutes = Math.floor(seconds / 60)
        if (minutes < 60) return `${minutes}m`
        const hours = Math.floor(minutes / 60)
        if (hours < 24) return `${hours}h`
        return `${Math.floor(hours / 24)}d`
      }
      // Completed tasks live in a collapsible "Completed (N)" section at the
      // FRONT of the list (collapsed by default, click the header to unfold).
      // Open tasks always stay visible below, in creation order.
      const raw = () => props.items ?? []
      const [showDone, setShowDone] = createSignal(false)
      const [hoverFold, setHoverFold] = createSignal(false)
      const doneList = () => doneTodos(raw())
      const openList = () => openTodos(raw())
      const visible = () => visibleTodos(raw(), showDone())
      const doneCount = () => doneList().length
      const activeID = () => openList()[0]?.id
      const activeIndex = () => activeTodoIndex(visible())
      const [traceTick, setTraceTick] = createSignal(0)
      const traceTimer = setInterval(() => setTraceTick((value) => value + 1), TRACE_TICK_MS)
      onCleanup(() => clearInterval(traceTimer))

      const [width, setWidth] = createSignal(40)
      const [hoverRemove, setHoverRemove] = createSignal<string | null>(null)
      const evalForSession = (): LiveEntry =>
        (live.bySession[props.sessionID ?? ""] ?? emptyEntry()) as LiveEntry
      const evalColor = (): any => {
        const score = evalForSession().score
        return score >= 80 ? OK_RGBA : score >= 60 ? HILITE_RGBA : STOP_RGBA
      }
      const cols = () => Math.max(16, width() - 1)
      // In a narrow sidebar the full "Completed (N)" toggle wraps mid-label
      // ("Completed (" / "101)") beside the title, so switch to a short form.
      const narrowHeader = () => cols() < 38
      // Full task text (never clipped) — wraps naturally across as many lines as needed.
      const textOf = (item: any) => String(item?.text ?? "").replace(/\s+/g, " ").trim()
      const stampOf = (item: any) =>
        `${item?.done ? "completed" : "added"} ${ago(item?.done ? item?.completedAt : item?.createdAt)}`
      const traceWidth = (item: any) => Math.max(6, Math.min(textOf(item).length, Math.max(6, cols() - 5)))
      // Compact rows: wrapped title + inline " · added 49s" + " [x]" on the same flow;
      // only the active task adds its animated trace line.
      const itemLines = (item: any) => {
        const avail = Math.max(12, cols() - 4)
        const chars = 4 + textOf(item).length + 3 + stampOf(item).length
        return Math.max(1, Math.ceil(chars / avail)) + (item?.id === activeID() ? 1 : 0)
      }
      const totalLines = () => visible().reduce((sum: number, item: any) => sum + itemLines(item), 0)
      const viewHeight = () => Math.min(Math.max(totalLines(), 1), TODO_VIEW_ROWS)

      // User override: the red [x] removes a task from the list outright.
      const removeItem = (id: string) => {
        const sid = props.sessionID || todoSessionID()
        if (!orcTodos || !sid || !id) return
        void (async () => {
          try {
            await orcTodos.remove({ sessionID: sid, id })
            await refreshTodos(sid)
          } catch {}
        })()
      }

      let scroller: any
      let scrollWarned = false
      const warnScroll = (stage: string, error: unknown) => {
        if (scrollWarned) return
        scrollWarned = true
        console.warn(`[orchestrator] todo auto-scroll ${stage} failed:`, String(error))
      }
      const itemDomID = (item: any) => `orc-todo-${item?.id ?? ""}`
      const scrollToTop = () => {
        try {
          if (!scroller) return
          if (typeof scroller.scrollTo === "function") scroller.scrollTo(0)
          else scroller.scrollTop = 0
        } catch {}
      }
      // Unfolding shows the completed block from its top instead of snapping
      // the view down to the active open task.
      const toggleDone = () => {
        const next = !showDone()
        setShowDone(next)
        if (next) {
          for (const ms of [0, 30, 80, 260, 400]) setTimeout(scrollToTop, ms)
        }
      }
      const applyScroll = () => {
        if (!scroller) return
        const list = visible()
        if (!list.length) return
        const index = Math.max(0, Math.min(activeIndex(), list.length - 1))
        const active = list[index]
        // OpenTUI: scrollChildIntoView(idOrRenderable, { align: "start" | "end", inset })
        try {
          if (active && typeof scroller.scrollChildIntoView === "function") {
            scroller.scrollChildIntoView(itemDomID(active), { align: "start" })
            return
          }
        } catch (error) {
          warnScroll("scrollChildIntoView", error)
        }
        // Fallback: computed line offset via the documented scrollTop property.
        try {
          let offset = 0
          for (let i = 0; i < index; i++) offset += itemLines(list[i])
          const max = Math.max(0, totalLines() - viewHeight())
          scroller.scrollTop = Math.max(0, Math.min(offset, max))
        } catch (error) {
          warnScroll("scrollTop fallback", error)
        }
      }
      const scrollSig = () =>
        visible()
          .map((item: any) => `${item?.id}:${item?.done ? 1 : 0}:${item?.completedAt ?? ""}:${item?.text ?? ""}`)
          .join("|") + `#${activeIndex()}#${width()}#${showDone() ? 1 : 0}`
      createEffect(() => {
        scrollSig()
        queueMicrotask(applyScroll)
        const first = setTimeout(applyScroll, 60)
        const second = setTimeout(applyScroll, 220)
        onCleanup(() => {
          clearTimeout(first)
          clearTimeout(second)
        })
      })

      return (
        <box
          flexDirection="column"
          onSizeChange={function (this: any) {
            const w = this?.width
            if (typeof w === "number" && w > 0) queueMicrotask(() => setWidth(w))
          }}
        >
          <box flexDirection="row">
            <text>
              <span style={{ fg: ORC_RGBA, bold: true }}>{` ⚑ ORC TODO `}</span>
              <span style={{ fg: OK_RGBA }}>{`${doneCount()}/${raw().length}`}</span>
            </text>
            {doneCount() > 0 ? (
              <text
                onMouseDown={(ev: any) => {
                  try {
                    ev?.preventDefault?.()
                  } catch {}
                  toggleDone()
                }}
                onMouseOver={() => setHoverFold(true)}
                onMouseOut={() => setHoverFold(false)}
              >
                <span style={{ fg: hoverFold() ? WHITE_RGBA : OK_RGBA, bold: true }}>
                  {`  ${showDone() ? "▾" : "▸"} ${narrowHeader() ? `${doneCount()} done` : `Completed (${doneCount()})`}`}
                </span>
              </text>
            ) : null}
          </box>
          <box height={1} width="100%" />
          {evalForSession().score > 0 ? (
            <text>
              <span style={{ fg: evalColor(), bold: true }}>
                {` ⚑ eval ${evalForSession().score}`}
              </span>
              <span style={{ fg: DIM_RGBA }}>
                {` · ${ago(evalForSession().scoreAt)}${evalForSession().scoreNote ? ` · ${clip(evalForSession().scoreNote, 70)}` : ""}`}
              </span>
            </text>
          ) : (
            <text>
              <span style={{ fg: DIM_RGBA }}>{` ⚑ eval — not run yet · /orcevalreport`}</span>
            </text>
          )}
          <box height={1} width="100%" />
          {visible().length > 0 ? (
            <scrollbox
              ref={(el: any) => {
                scroller = el
              }}
              height={viewHeight()}
              width="100%"
              scrollY={true}
              scrollX={false}
              verticalScrollbarOptions={{ visible: false }}
              horizontalScrollbarOptions={{ visible: false }}
              onSizeChange={() => queueMicrotask(applyScroll)}
            >
              {visible().map((item: any) => {
                const text = textOf(item)
                const isActive = item?.id === activeID()
                return (
                  <box id={itemDomID(item)} flexDirection="column">
                    <box flexDirection="row" width="100%">
                      <text flexGrow={1}>
                        <span style={{ fg: item?.done ? OK_RGBA : ORC_RGBA, bold: true }}>{item?.done ? "[●]" : "[ ]"}</span>
                        <span style={{ fg: item?.done ? DIM_RGBA : ORC_RGBA }}>{` ${text}`}</span>
                        <span style={{ fg: DIM_RGBA }}>{`\u00a0·\u00a0${stampOf(item).replace(/\s+/g, "\u00a0")}`}</span>
                      </text>
                      <text
                        onMouseDown={(ev: any) => {
                          try {
                            ev?.preventDefault?.()
                          } catch {}
                          removeItem(String(item?.id ?? ""))
                        }}
                        onMouseOver={() => setHoverRemove(item?.id ?? null)}
                        onMouseOut={() => setHoverRemove((h) => (h === item?.id ? null : h))}
                      >
                        <span style={{ fg: hoverRemove() === item?.id ? WHITE_RGBA : STOP_RGBA, bold: true }}>
                          {" [x]"}
                        </span>
                      </text>
                    </box>
                    {isActive ? (
                      <text>
                        <span style={{ fg: DIM_RGBA }}>
                          {`     ${"─".repeat(traceTick() % Math.max(1, traceWidth(item) - 3))}`}
                        </span>
                        <span style={{ fg: WHITE_RGBA }}>{`───`}</span>
                        <span style={{ fg: DIM_RGBA }}>
                          {`${"─".repeat(Math.max(0, traceWidth(item) - (traceTick() % Math.max(1, traceWidth(item) - 3)) - 3))}`}
                        </span>
                      </text>
                    ) : null}
                  </box>
                )
              })}
            </scrollbox>
          ) : null}
        </box>
      )
    }

    const removeSlot = ctx.ui.slot({
      prepend: "session.composer.top",
      render: (input: any) => <Badge sessionID={input.sessionID} />,
    })

    // Optional config shortcut: plugins: [{ package: "./plugins/orchestrator", options: { model: "provider/model" } }]
    if (!cfg.model && typeof ctx.options?.model === "string") {
      void resolveModel(ctx.options.model).then((ref) => {
        if (!alive) return
        if (ref) void setModel(ref)
      })
    }

    // Warm this location's model registry so the first review does not hit a cold
    // "Model not found" from generate.
    void syncModels()

    const scoreTimer = setInterval(() => scoreTick(), SCORE_TICK_MS)

    const cleanup = () => {
      alive = false
      clearInterval(scoreTimer)
      clearInterval(pulseTimer)
      clearInterval(todoRefreshTimer)
      if (typeof todoUnsub === "function") {
        try {
          todoUnsub()
        } catch {}
      }
      if (typeof todoSlot === "function") {
        try {
          todoSlot()
        } catch {}
      }
      if (hideTimer) clearTimeout(hideTimer)
      offs.forEach((off) => {
        try {
          off()
        } catch {}
      })
      if (typeof removeSlot === "function") removeSlot()
    }
    ;(cleanup as any).orcRead = { ...orcFiles.status, summary: orcSummary() }
    return cleanup
}
