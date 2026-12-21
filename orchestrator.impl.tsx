/** @jsxImportSource @opentui/solid */
import { createEffect, createSignal, onCleanup } from "solid-js"
import { RGBA } from "@opentui/core"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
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
  // Periodic worker evaluation (1-100, every 15 min of active work)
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
  'If the worker AI stops or loses control while open ORC todo items still remain, and it is NOT asking the user a question, nudge it back into commission: use "steer" to tell it to continue with the next open todo. Do not nudge when it is waiting on a question for the user, or when all todos are done.',
  "",
  "Reply with ONLY a JSON object, no markdown, no prose:",
  '{"verdict":"ok"|"steer"|"stop","severity":1,"message":"what is wrong and what to do instead; empty when verdict is ok","note":"one short sentence describing the latest state of the work, in plain language","todo":{"add":["short imperative item"],"checkOff":["id or exact item text"]}}',
  "",
  'Rules: when you notice a real issue — even a small one about correctness, completeness, verification, or following what the user asked — speak up instead of letting it slide. Use "steer" with a short, concrete next step (e.g. "run the test suite before claiming the fix works"; "the user asked for X, not Y"). Keep messages specific and non-repetitive. Reserve "ok" for turns that are genuinely on track. Do not nitpick harmless style preferences. Never use steer for status updates, encouragement, or recaps. Use "stop" only for a clearly wrong, destructive or hopeless path; severity 1-3 (3 = urgent). When verdict is "ok", message must be "".',
  'The "note" is private (never shown to the agent): one plain sentence (max 20 words) describing what is happening now, used only when the user asks for a manual check. Never write filler like "everything is fine".',
  'The "todo" object is optional and is how you manage the list: "add" takes at most 5 short imperative items, "checkOff" takes at most 5 ids or exact item texts of work that is actually complete. Never re-add an item that is already open or a rewording of one. If the user asked to add several tasks, add every distinct one. Omit "todo" entirely when nothing changes.',
].join("\n")

// Hard-coded ORC startup rules. Injected into EVERY supervisor prompt (review,
// report, direct chat, check-in) so ORC always gets them, even when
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
  "RESUME NUDGE: Whenever the worker AI stops, goes idle, or loses control while open TODO items still remain in the CURRENT ORC TODO LIST, nudge it back into commission — steer it to continue with the next open todo — unless the worker is asking the user a question or waiting on user input. Never nudge when all todos are done or only the user's answer is needed.",
  "",
  "PERSISTENT MEMORY — .orchistory: At the start of every session, open .orchistory in the project root (the directory where opencode was started) and read it fully before doing any work. Treat .orchistory as your long-term memory; it survives across sessions, the chat context does not. After reading, locate every entry prefixed IMPORTANT: and keep those in mind for the entire session — they are standing context you must not lose.",
  "RECORDING NOTES: Whenever the user asks you to record, remember, note, save, or don't forget something — or marks it IMPORTANT / important — write it to .orchistory immediately. Append new notes; never erase or rewrite earlier entries. To update an old note, add a new dated Correction: or Superseded: entry instead of deleting it. Format each entry: '### YYYY-MM-DD — short title', one or more lines of detail, prefix the first line with IMPORTANT: when the user said it matters. Also add a one-line copy under the 'Important notes (watch these)' section at the top of .orchistory. Confirm briefly to the user that the note was saved.",
  "WATCHING FOR IMPORTANT NOTES: Before finishing any task, re-check .orchistory for IMPORTANT: entries that apply and confirm you honored them. If a note is no longer relevant, don't delete it — append a dated Resolved: / Superseded: entry.",
  "PERIODIC CHECK-INS: During any task that takes longer than ~3 minutes, post a brief status update at least once every 3 minutes — don't go silent while working. Keep it to one or two lines: what is being done right now and progress so far (e.g. 'Still working — finished X, moving on to Y'). Don't pad short tasks with updates; this applies only to long-running work.",
  "SCOPE: Keep both files (.orcAgents.md and .orchistory) in the project root only. Do not add pointers to AGENTS.md, CLAUDE.md, or any main-AI config — this memory system is ORC-only. When a new project starts, copy both .orcAgents.md and .orchistory into that project's root directory.",
  "",
  "PROJECT AGENT RULES — FEATURE LOG (mandatory): Add every feature put into the engine to features.md in this directory — no matter how small. Update features.md in the same change that adds or materially changes the feature; do not defer it. Each entry should be a short, concrete description (include the flag, script syntax, shader, or file path when useful). This applies to gameplay/script features, rendering, physics, input, tooling, probes, and engine infrastructure alike. Enforce this on the worker AI.",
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

const CHECKIN_RULES = [
  "You are the Orchestrator posting a brief progress check-in about an AI coding agent that is actively working (you are nudged every 3 minutes while it is running).",
  "Base it only on the transcript and CURRENT ORC TODO LIST below; never invent progress.",
  "Reply with ONLY the check-in text, plain text, no JSON, no markdown, no preamble: one or two short lines (max 30 words) saying what the agent is doing right now and progress so far.",
].join("\n")

const CHECKIN_EVERY_MS = 3 * 60 * 1000
const CHECKIN_TICK_MS = 15_000
// Grace window for activity detection: bridges brief "not running" flickers
// between tool calls during a live turn, then goes quiet when genuinely idle.
const IDLE_GRACE_MS = 90_000
// Idle check-in loop guard: a check-in note wakes the worker, whose quick
// "Standing by" reply must NOT count as activity (or ORC pings again in 3 min
// forever and burns tokens). `running` during this window after a note is
// treated as the ping-back. After CHECKIN_IDLE_LIMIT reports with no real
// worker movement, ORC goes dormant until the worker actually moves again.
const CHECKIN_PINGBACK_IGNORE_MS = 60_000
const CHECKIN_IDLE_LIMIT = 2

// Worker evaluation: ORC scores the worker 1-100 every 15 minutes of active work.
const SCORE_EVERY_MS = 15 * 60 * 1000
const SCORE_RULES = [
  "You are the Orchestrator evaluating the worker AI's performance in this OpenCode session. Judge only from the transcript and CURRENT ORC TODO LIST below; never invent work.",
  "Give the worker a score from 1 to 100: 50 = acceptable, 70-89 = solid work, 90-100 = excellent; 30-49 = sloppy; under 30 = poor/failing (loops, ignored errors, false claims, untracked work, ignoring the user). Consider verification of claims, following instructions, real progress, TODO discipline, loop avoidance and clarity.",
  "Reply with ONLY a JSON object, no markdown, no prose:",
  '{"score": 1-100, "summary": "one short sentence (max 20 words) explaining the score"}',
].join("\n")

const EVAL_REPORT_RULES = [
  "You are the Orchestrator writing a detailed performance evaluation of the worker AI for the user. Base it only on the transcript and CURRENT ORC TODO LIST below; never invent work.",
  "Line 1 must be exactly: SCORE: <number>/100  (same scale: 50 acceptable, 70-89 solid, 90-100 excellent, 30-49 sloppy, under 30 poor).",
  "Then exactly these plain-text sections:",
  "WHY: 2-4 short bullets citing concrete things the worker did that justify the score.",
  "PRAISE: what the worker did well — be specific; write 'none yet' if nothing stands out.",
  "DISCOURSE: constructive critique — what to improve or watch next, concrete and actionable.",
  "Plain text only, no JSON, no markdown fences, max 220 words.",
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
      initial: { model: null as ModelRef | null, enabled: {} as Record<string, boolean> },
    })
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
    // Periodic check-ins: while an enabled session is running, post a brief status update
    // at least once every 3 minutes. State resets when the session goes idle.
    const checkinState = new Map<string, { lastCheckin: number; idleStreak: number; lastMoveAt: number }>()
    const checkinBusy = new Set<string>()
    const lastActiveAt = new Map<string, number>()
    // Dormant sessions (too many idle check-ins): sessionID -> stoppedAt timestamp.
    const dormant = new Map<string, number>()
    // When ORC last posted a check-in note (to ignore the provoked reply as activity).
    const lastCheckinPostedAt = new Map<string, number>()
    // Periodic worker evaluation (score 1-100 every 15 min of active work)
    const scoreLastAt = new Map<string, number>()
    const scoreBusy = new Set<string>()

    // /orcflush: reset every piece of ORC runtime memory (review dedupe, steer caps,
    // check-in timers, live badge counters). With "all", also reset the project memory
    // files (.orcAgents.md and .orchistory) back to their bundled templates.
    const flushMemory = (opts: { all?: boolean } = {}): { cleared: string[]; error?: string } => {
      reviewed.clear()
      busy.clear()
      steerTimes.clear()
      lastAction.clear()
      lastCorrection.clear()
      checkinState.clear()
      checkinBusy.clear()
      lastActiveAt.clear()
      dormant.clear()
      lastCheckinPostedAt.clear()
      scoreLastAt.clear()
      scoreBusy.clear()
      updateLive((draft: any) => {
        draft.bySession = {}
        draft.reviews = 0
        draft.interventions = 0
      })
      const cleared = ["review history", "steer caps + dedupe", "check-in timers", "live counters"]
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

    // Per-session on/off: supervision (and periodic check-ins) is ON by default for every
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

    const chimeIn = async (sessionID: string) => {
      const model = modelOf()
      if (!model || busy.has(sessionID) || checkinBusy.has(sessionID)) return
      if (!isOwnProjectSession(sessionID)) return
      checkinBusy.add(sessionID)
      try {
        const messages = await messagesOf(sessionID)
        if (!alive) return
        const orc = orcPreamble()
        const todos = await todoBlock(sessionID)
        const raw = await askSupervisor(
          model,
          `${CHECKIN_RULES}\n\n${orc ? `${orc}\n\n` : ""}${todos ? `${todos}\n\n` : ""}TRANSCRIPT:\n${transcriptOf(messages)}`,
        )
        if (!alive) return
        const text =
          String(raw)
            .replace(/^```[a-z]*\s*/i, "")
            .replace(/\s*```$/, "")
            .trim() || "standing by — check the ORC TODO list for what remains."
        await note(sessionID, `check-in — ${clip(text, 260)}`)
      } catch (error) {
        if (alive) console.warn("[orchestrator] check-in failed:", error)
      } finally {
        checkinBusy.delete(sessionID)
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
    // grace window, or genuinely running (not the quick "Standing by" reply that
    // our own check-in note provokes right after posting). Synthetic notes and
    // text-only acknowledgement replies never count as activity.
    const isSessionActive = (id: string, now: number): boolean => {
      const postedAt = lastCheckinPostedAt.get(id) ?? 0
      let running = false
      try {
        running = ctx.data.session.status(id) === "running" && now - postedAt > CHECKIN_PINGBACK_IGNORE_MS
      } catch {}
      const movedAt = latestWorkerMoveAt(id)
      const recentlyMoved = movedAt > 0 && now - movedAt < IDLE_GRACE_MS
      if (running || recentlyMoved) lastActiveAt.set(id, now)
      return running || recentlyMoved || now - (lastActiveAt.get(id) ?? 0) < IDLE_GRACE_MS
    }

    const nudgeTick = () => {
      if (!alive || !modelOf()) return
      const now = Date.now()
      // Nudge ORC every 3 minutes ONLY while the worker is really active; stay
      // silent when idle. Limit idle reports and then go dormant until the worker
      // actually moves again, so check-in ping-pong can never burn tokens.
      for (const id of candidateSessionIDs()) {
        if (!isEnabled(id) || !isTopLevel(id) || !isOwnProjectSession(id)) continue
        const movedAt = latestWorkerMoveAt(id)
        // Dormant: stay silent until the worker genuinely moves again.
        if (dormant.has(id)) {
          if (movedAt > (dormant.get(id) ?? 0)) {
            dormant.delete(id)
            checkinState.set(id, { lastCheckin: now, idleStreak: 0, lastMoveAt: movedAt })
          }
          continue
        }
        const active = isSessionActive(id, now)
        const state = checkinState.get(id)
        if (!state) {
          if (active) checkinState.set(id, { lastCheckin: now, idleStreak: 0, lastMoveAt: movedAt })
          continue
        }
        const movedSinceLast = movedAt > state.lastMoveAt
        if (movedSinceLast) {
          state.lastMoveAt = movedAt
          state.idleStreak = 0
        }
        if (!active) {
          // Idle: drop the cadence; next real work burst starts fresh.
          checkinState.delete(id)
          continue
        }
        if (now - state.lastCheckin < CHECKIN_EVERY_MS) continue
        // A review/check-in is already in flight: try again on the next tick.
        if (busy.has(id) || checkinBusy.has(id)) continue
        if (!movedSinceLast) {
          // Worker hasn't moved since the last report: an idle check-in.
          state.idleStreak += 1
          if (state.idleStreak > CHECKIN_IDLE_LIMIT) {
            dormant.set(id, now)
            checkinState.delete(id)
            continue
          }
        }
        state.lastCheckin = now
        lastCheckinPostedAt.set(id, now)
        void chimeIn(id)
      }
    }

    // ORC evaluates the worker: score 1-100 + one-line summary, every 15 minutes
    // of active work. Stored on the live badge entry (score/scoreAt/scoreNote).
    const evaluateWorker = async (sessionID: string) => {
      const model = modelOf()
      if (!model || busy.has(sessionID) || checkinBusy.has(sessionID) || scoreBusy.has(sessionID)) return
      if (!isOwnProjectSession(sessionID)) return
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
        let scoreRaw = Number(parsed?.score ?? parsed?.rating ?? parsed?.value)
        // Supervisors sometimes wrap JSON in prose or use "score: 87" instead —
        // don't silently drop the evaluation in that case.
        if (!Number.isFinite(scoreRaw)) {
          const match = String(raw).match(/(?:score|rating)\s*[:=]\s*(\d{1,3})/i)
          if (match) scoreRaw = Number(match[1])
        }
        if (!Number.isFinite(scoreRaw)) {
          if (alive) toast(`Evaluation reply had no score: ${clip(raw, 120)}`, "warning")
          return
        }
        const score = Math.max(1, Math.min(100, Math.round(scoreRaw)))
        const summary =
          typeof parsed?.summary === "string"
            ? parsed.summary.trim()
            : typeof parsed?.note === "string"
              ? parsed.note.trim()
              : String(raw).match(/(?:summary|reason)\s*:\s*([^\n]+)/i)?.[1]?.trim() ?? ""
        patch(sessionID, (entry) => {
          entry.score = score
          entry.scoreAt = Date.now()
          entry.scoreNote = clip(summary, 160)
        })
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
        if (busy.has(id) || checkinBusy.has(id) || scoreBusy.has(id)) continue
        scoreLastAt.set(id, decision.last ?? now)
        firstScoreDone.add(id)
        void evaluateWorker(id)
      }
    }

    const review = async (sessionID: string, options: { force?: boolean } = {}) => {
      try {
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
        const scoreMatch = report.match(/SCORE:\s*(\d{1,3})\s*\/\s*100/i) || report.match(/\b(\d{1,3})\s*\/\s*100\b/)
        if (scoreMatch) {
          const score = Math.max(1, Math.min(100, parseInt(scoreMatch[1], 10)))
          const whyLine = report.match(/WHY:\s*([^\n]+)/i)?.[1] ?? ""
          patch(sessionID, (entry) => {
            entry.score = score
            entry.scoreAt = Date.now()
            entry.scoreNote = clip(whyLine || report.split("\n").find((line) => line.trim() && !/^SCORE:/i.test(line)) || "", 160)
          })
          scoreLastAt.set(sessionID, Date.now())
        }
        patch(sessionID, (entry) => {
          entry.state = "watching"
          entry.reviewedAt = Date.now()
        })
        // 1) chat channel: ORC notice (worker sees the full payload, user the notice line)
        const headline = scoreMatch ? `SCORE ${scoreMatch[1]}/100` : "eval report"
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

    const showHelp = () =>
      ctx.ui.dialog.alert({
        title: "Orchestrator supervisor",
        message: [
          "/orcon — reload the plugin from source (code changes take effect)",
          "/orcoff — completely unload the plugin",
          "/orcmodel [provider/model] - pick the supervisor model (own login); no argument opens the picker",
          "/orcflush [all] - flush ORC memory (review history, steer caps, check-in timers, live counters; 'all' also resets .orcAgents.md and .orchistory to templates)",
          "/orccheck - review this session right now",
          "/orcreport — full status report from the supervisor, posted to the chat",
          "/orcevalreport — detailed worker evaluation (score 1-100, why, praise, discourse) posted to chat and opened in the private ORC pane",
          "/orcmsg <msg> (alias /om) — message the supervisor; reply appears in a popup you can reply from",
          "/orcchat — private back-and-forth chat modal with the supervisor",
          "/orcstatus — summary of the current state",
          "/orctodoon — ORC takes sole control of TODOs (hides built-in todowrite, shows ORC list in right pane)",
          "/orctodooff — restore the built-in todo tool and hide ORC's list",
          "/regorc — enter your access token",
          "/orchelp — this help",
          "",
          "ORC is the ONLY one in charge of TODOs. The main AI must route todo requests through orcaddtodo / orccheckofftodo, never the built-in todowrite.",
          "",
          "After each turn the supervisor model reads the recent chat and only speaks up when something is wrong. It never blocks you: any supervisor error is ignored.",
          "ORC scores the worker 1-100 every 15 minutes of active work; the score is shown as a '★ score N/100' line on the ORC badge bar.",
        ].join("\n"),
      })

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
              `ORC ${sessionID && isEnabled(sessionID) ? "ON" : "OFF"} · ${shortName(modelOf(), "no model")} · rev ${entry.reviews} · steer ${entry.interventions} · last ${entry.verdict ?? "none"}${entry.score > 0 ? ` · score ${entry.score}/100` : ""}`,
              "info",
            )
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
            <box width="100%" flexDirection="row" justifyContent="center" backgroundColor={bannerColor()}>
              <text>
                <span style={{ bg: bannerColor(), fg: on() || entry().state === "stopping" ? INK_RGBA : ORC_RGBA, bold: true }}>
                  {`── ⚑ ORC ON · ${shortName(model(), "no supervisor model")} · ${stateText()} ── `}
                  <span onMouseDown={() => ctx.keymap.dispatch("orchestrator.off")}>/orcoff</span>
                  <span onMouseDown={() => void pickModel()}> · /orcmodel</span>
                  <span onMouseDown={() => void showHelp()}> · /orchelp</span>
                  {!checkShape(vault.key ?? "") ? (
                    <span style={{ bg: bannerColor(), fg: INK_RGBA, bold: true }}>{` · [ nag ${nagCountdown()} ]`}</span>
                  ) : null}
                </span>
              </text>
            </box>
          ) : null}
          {on() && topLevel() ? (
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
              <span style={{ fg: scoreColor(), bold: true }}>{`  ★ score ${entry().score}/100`}</span>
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
          {on() && topLevel() && entry().message ? (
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
                {` ⚑ eval ${evalForSession().score}/100`}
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

    const checkinTimer = setInterval(() => nudgeTick(), CHECKIN_TICK_MS)
    const scoreTimer = setInterval(() => scoreTick(), CHECKIN_TICK_MS)

    const cleanup = () => {
      alive = false
      clearInterval(checkinTimer)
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
