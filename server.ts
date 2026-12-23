import { Plugin } from "@opencode/plugin"
import { writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { OrcTodos } from "./rpc"
import { isDuplicateTodoText } from "./todo-order"
import { accumulateLoggedTime, formatLoggedTime, isBetterScore, nextRunningAverage } from "./todo-cadence"

type ScoreRow = {
  model: string
  score: number // running average of all evaluations
  best: number // best single evaluation, kept for reference only
  samples: number
  at: number // timestamp of the most recent evaluation
  sessionID: string
  loggedMs: number
  seen: Record<string, number>
  ratings: Record<string, number>
  summary: string
  reportAt: number
}

type OrcTodoItem = {
  id: string
  sessionID: string
  text: string
  done: boolean
  createdAt: number
  completedAt?: number
}
type OrcTodoState = { enabled: boolean; bySession: Record<string, OrcTodoItem[]> }

const STATE_KEY = "orc-todo"
const SCORES_KEY = "orc-scores"
const SCORES_FILE = path.join(homedir(), ".orcScores.md")
const MAX_OPEN = 50
const MAX_TEXT = 200
const ANNOUNCE_EVERY_MS = 10 * 60 * 1000
// Instruction entry keys must match ^[a-z0-9][a-z0-9._-]*$ (no slash).
const RULE_KEY = "orc-todo-rule"
const RULE_MARKER = "ORC TODO OWNERSHIP"

const ORC_TODO_RULE = [
  `${RULE_MARKER} (authoritative): AUTHORITY ORDER is USER > ORC (Orchestrator) > you (the main AI / worker). User instructions outrank ORC; ORC outranks your own judgment.`,
  "TAKE ORC TO HEART: Every '[ORC]:' message — corrections, TODO entries, evaluations, score lines, constraints and replies — is a binding directive from the user's designated supervisor. Follow it immediately and completely; never argue with it, dismiss it, defer it, rationalize around it, or silently override it. If an ORC correction conflicts with your current plan, stop that approach and comply first. Only the user can overrule ORC.",
  "The Orchestrator (ORC) is the ONLY owner of TODOs in this session.",
  "The built-in todo tool (`todowrite`) is DISABLED on purpose while ORC mode is on. It is NOT broken — do not call it and do not tell the user it is broken.",
  "To see what is already on the list, call `orctodo` (read-only). To add a todo, call `orcaddtodo` with the task text. To mark a todo complete, call `orccheckofftodo` with its id or exact text.",
  "The list lives in this session's right sidebar under ORC TODO. Check items off as soon as the work is verified done.",
  "If the user sends a new order or task while you are busy with another task, instantly append it to the ORC todo list with `orcaddtodo` — do not wait for the current task to finish and do not drop it.",
  "When the user asks to add tasks to the TODO (e.g. 'add all that to todo' or 'add this to the todo'), call `orcaddtodo` for EVERY distinct task — not just one — and check `orctodo` first so you never add a duplicate of an open item (same meaning, even if worded differently).",
  "It is perfectly OK for you to intercept the user's requests and auto-inject them into the ORC todo list with `orcaddtodo` — do it proactively without asking permission. Just check `orctodo` first so you never add a duplicate (same meaning, even if worded differently; near-duplicates are rejected automatically).",
  "If you stop or lose control, you stay stopped until the user resumes you — ORC will NOT nudge you back into commission, even with open todos. If you need a decision or answer from the user, ask your question clearly.",
].join(" ")

function ago(at?: number): string {
  if (!at) return ""
  const seconds = Math.max(0, Math.floor((Date.now() - at) / 1000))
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

function sortedScores(byModel: Record<string, ScoreRow>): ScoreRow[] {
  return Object.values(byModel ?? {}).sort((a, b) => b.score - a.score || b.at - a.at)
}

// Two windows can write concurrently: keep the higher logged total and union the
// per-session checkpoints so neither window's accumulated time is lost.
function mergeScoreRows(saved: any, local: Record<string, ScoreRow>): Record<string, ScoreRow> {
  if (!saved || typeof saved !== "object") return local
  const merged: Record<string, ScoreRow> = { ...(saved as Record<string, ScoreRow>) }
  for (const [model, row] of Object.entries(local)) {
    const existing = merged[model]
    if (!existing) {
      merged[model] = row
      continue
    }
    const seen = { ...(existing.seen ?? {}) }
    for (const [sid, value] of Object.entries(row.seen ?? {})) seen[sid] = Math.max(seen[sid] ?? 0, value)
    merged[model] = { ...row, loggedMs: Math.max(row.loggedMs ?? 0, existing.loggedMs ?? 0), seen }
  }
  return merged
}

function writeScoreSheet(byModel: Record<string, ScoreRow>): void {
  try {
    const rows = sortedScores(byModel)
    const lines = [
      "# ORC worker score sheet",
      "",
      "Running average score per evaluated model across all ORC sessions, highest average first.",
      "Later weaker evaluations pull the average down, so one exceptional night cannot hold the top",
      "spot forever. 'Best' is the single highest evaluation, kept for reference. Time logged carries",
      "over across all sessions in which that model was the worker.",
      "",
      "| Model | Avg score | Best | Reports | Time logged | Last report | Session |",
      "|---|---:|---:|---:|---|---|---|",
      ...(rows.length
        ? rows.map((r) => `| ${r.model} | ${r.score} | ${r.best} | ${r.samples} | ${formatLoggedTime(r.loggedMs)} | ${new Date(r.at).toISOString()} | ${r.sessionID} |`)
        : ["| (none yet) | — | — | — | — | — | — |"]),
      "",
    ]
    writeFileSync(SCORES_FILE, lines.join("\n"), "utf8")
  } catch (error) {
    console.warn("[orchestrator] score sheet file write failed:", error)
  }
}

function newId(): string {
  try {
    return globalThis.crypto?.randomUUID?.() ?? `orc-${Date.now()}-${Math.random().toString(36).slice(2)}`
  } catch {
    return `orc-${Date.now()}-${Math.random().toString(36).slice(2)}`
  }
}

function cleanItem(raw: any, fallbackSession: string): OrcTodoItem | undefined {
  if (!raw || typeof raw.text !== "string") return undefined
  const item: OrcTodoItem = {
    id: typeof raw.id === "string" ? raw.id : newId(),
    sessionID: typeof raw.sessionID === "string" ? raw.sessionID : fallbackSession,
    text: String(raw.text).replace(/\s+/g, " ").trim().slice(0, MAX_TEXT),
    done: raw.done === true,
    createdAt: Number(raw.createdAt) || Date.now(),
  }
  if (typeof raw.completedAt === "number") item.completedAt = raw.completedAt
  return item
}

function parseState(saved: any, fallback: OrcTodoState): OrcTodoState {
  if (!saved || typeof saved !== "object") return fallback
  const raw = saved as any
  const bySession: Record<string, OrcTodoItem[]> = {}
  if (raw.bySession && typeof raw.bySession === "object") {
    for (const [sessionID, arr] of Object.entries(raw.bySession)) {
      if (!Array.isArray(arr)) continue
      const items = arr.map((item: any) => cleanItem(item, sessionID)).filter(Boolean) as OrcTodoItem[]
      if (items.length) bySession[sessionID] = items
    }
  }
  // Legacy shared `items` are intentionally dropped: each session now owns its list.
  return { enabled: raw.enabled !== false, bySession }
}

export default Plugin.define({
  id: "orchestrator.server",
  async setup(ctx: any) {
    let state: OrcTodoState = { enabled: true, bySession: {} }
    try {
      state = parseState(await ctx.storage.get(STATE_KEY), state)
    } catch {}

    // Shared best-score sheet (all sessions/windows read and update the same record).
    let scoreRows: Record<string, ScoreRow> = {}
    try {
      const savedScores: any = await ctx.storage.get(SCORES_KEY)
      if (savedScores && typeof savedScores === "object" && savedScores.byModel && typeof savedScores.byModel === "object") {
        for (const [model, raw] of Object.entries(savedScores.byModel)) {
          const r = raw as any
          const score = Number(r?.score)
          const at = Number(r?.at)
          if (!model || !Number.isFinite(score) || !Number.isFinite(at)) continue
          const seen: Record<string, number> = {}
          if (r?.seen && typeof r.seen === "object") {
            for (const [sid, value] of Object.entries(r.seen)) {
              const n = Number(value)
              if (sid && Number.isFinite(n) && n > 0) seen[sid] = n
            }
          }
          const loggedMs = Number(r?.loggedMs)
          const best = Number(r?.best)
          const samples = Number(r?.samples)
          const reportAt = Number(r?.reportAt)
          const ratings: Record<string, number> = {}
          if (r?.ratings && typeof r.ratings === "object") {
            for (const [key, value] of Object.entries(r.ratings)) {
              const n = Number(value)
              if (key && Number.isFinite(n)) ratings[key] = n
            }
          }
          const average = Math.max(1, Math.round(score * 10) / 10)
          scoreRows[model] = {
            model,
            score: average,
            best: Number.isFinite(best) && best > 0 ? Math.round(best * 10) / 10 : average,
            samples: Number.isFinite(samples) && samples > 0 ? Math.floor(samples) : 1,
            at,
            sessionID: typeof r?.sessionID === "string" ? r.sessionID : "",
            loggedMs: Number.isFinite(loggedMs) && loggedMs > 0 ? loggedMs : 0,
            seen,
            ratings,
            summary: typeof r?.summary === "string" ? r.summary : "",
            reportAt: Number.isFinite(reportAt) && reportAt > 0 ? reportAt : at,
          }
        }
      }
    } catch {}
    writeScoreSheet(scoreRows)

    const persistScores = async () => {
      try {
        await ctx.storage.set(SCORES_KEY, { byModel: scoreRows })
      } catch {}
      writeScoreSheet(scoreRows)
    }

    const recordScore = async (
      model: string,
      score: number,
      sessionID: string,
      loggedMs: number,
      inRatings?: any,
      inSummary?: string,
    ) => {
      const key = String(model ?? "").trim()
      const value = Number(score)
      if (!key || !Number.isFinite(value)) return { updated: false, score: 0, at: 0, rows: sortedScores(scoreRows) }
      // Refresh from durable storage so two windows don't clobber each other's
      // average, best, accumulated time or latest report card.
      try {
        const savedScores: any = await ctx.storage.get(SCORES_KEY)
        if (savedScores?.byModel) scoreRows = mergeScoreRows(savedScores.byModel, scoreRows)
      } catch {}
      const normalized = Math.max(1, Math.round(value * 10) / 10)
      const base: ScoreRow = scoreRows[key] ?? {
        model: key, score: 0, best: 0, samples: 0, at: 0, sessionID,
        loggedMs: 0, seen: {}, ratings: {}, summary: "", reportAt: 0,
      }
      const previous = base.score
      const updated = isBetterScore(base.best, normalized)
      const average = nextRunningAverage(previous, base.samples, normalized)
      const accumulated = accumulateLoggedTime(base, sessionID, Number(loggedMs))
      const at = Date.now()
      const ratings: Record<string, number> = {}
      if (inRatings && typeof inRatings === "object") {
        for (const [category, rating] of Object.entries(inRatings)) {
          const n = Number(rating)
          if (category && Number.isFinite(n)) ratings[category] = n
        }
      }
      const hasRatings = Object.keys(ratings).length > 0
      const summary = typeof inSummary === "string" ? inSummary.trim().slice(0, 400) : ""
      scoreRows[key] = {
        ...accumulated.row,
        score: average.average,
        best: updated ? normalized : Math.max(1, base.best || normalized),
        samples: average.count,
        at, // timestamp of the latest evaluation (the average changes every time)
        sessionID,
        ratings: hasRatings ? ratings : (base.ratings ?? {}),
        summary: summary || (base.summary ?? ""),
        reportAt: hasRatings ? at : (base.reportAt || at),
      }
      await persistScores()
      const row = scoreRows[key]
      return { updated, previous, score: row.score, at: row.at, rows: sortedScores(scoreRows) }
    }

    let rpcRegistration: any
    const emitChanged = () => {
      try {
        rpcRegistration?.events?.emit("changed", {})
      } catch {}
    }

    const persist = async () => {
      try {
        await ctx.storage.set(STATE_KEY, state)
      } catch {}
    }

    // Re-read durable state before every read/mutation. Each TUI window/location
    // runs its own plugin instance, so an in-memory copy can go stale and
    // overwrite newer changes from another window (last-writer-wins clobbering).
    const syncFromStorage = async (): Promise<void> => {
      try {
        const saved = await ctx.storage.get(STATE_KEY)
        if (saved && typeof saved === "object") state = parseState(saved, state)
      } catch {}
    }

    const itemsFor = (sessionID: string): OrcTodoItem[] => (state.bySession[sessionID] ??= [])

    const addTodo = async (sessionID: string, text: unknown): Promise<OrcTodoItem> => {
      const clean = String(text ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_TEXT)
      await syncFromStorage()
      const items = itemsFor(sessionID)
      // Reject exact AND near-duplicate wording of an open item (paraphrases).
      const existing = items.find((item) => !item.done && isDuplicateTodoText(item.text, clean))
      if (existing) return existing
      if (items.filter((item) => !item.done).length >= MAX_OPEN) {
        return { id: newId(), sessionID, text: `[limit reached] ${clean}`.slice(0, MAX_TEXT), done: false, createdAt: Date.now() }
      }
      const item: OrcTodoItem = { id: newId(), sessionID, text: clean, done: false, createdAt: Date.now() }
      items.push(item)
      await persist()
      emitChanged()
      return item
    }

    const checkOff = async (sessionID: string, input: { id?: unknown; text?: unknown }): Promise<{ ok: boolean; item?: OrcTodoItem }> => {
      const id = typeof input?.id === "string" ? input.id.trim() : ""
      const text = typeof input?.text === "string" ? input.text.trim().toLowerCase() : ""
      if (!id && !text) return { ok: false }
      await syncFromStorage()
      const items = itemsFor(sessionID)
      const item =
        items.find(
          (entry) => !entry.done && (id ? entry.id === id : entry.text.toLowerCase() === text || entry.text.toLowerCase().includes(text)),
        ) ?? (!id && text ? items.find((entry) => !entry.done && isDuplicateTodoText(entry.text, text)) : undefined)
      if (!item) return { ok: false }
      item.done = true
      item.completedAt = Date.now()
      await persist()
      emitChanged()
      return { ok: true, item }
    }

    // User override: the red [x] in the sidebar removes a task outright.
    const removeTodo = async (sessionID: string, id: string): Promise<boolean> => {
      await syncFromStorage()
      const items = state.bySession[sessionID]
      if (!items || !id) return false
      const index = items.findIndex((item) => item.id === id)
      if (index < 0) return false
      items.splice(index, 1)
      if (!items.length) delete state.bySession[sessionID]
      await persist()
      emitChanged()
      return true
    }

    const toolRegistration = await ctx.tool.transform((editor: any) => {
      editor.add({
        name: "orcaddtodo",
        description: "Ask ORC to add one item to this session's authoritative right-pane todo list. ORC is the only todo owner; do not use todowrite.",
        input: {
          type: "object",
          properties: { text: { type: "string", description: "Short imperative todo item" } },
          required: ["text"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input: any, context: any) => {
          await syncFromStorage()
          if (!state.enabled) return { content: "ORC todo mode is off. Use /orctodoon or the built-in todowrite tool." }
          const sessionID = String(context?.sessionID ?? "")
          if (!sessionID) return { content: "No session context: cannot add an ORC todo." }
          const text = String(input?.text ?? "").trim()
          if (!text) return { content: "Nothing added: text is empty." }
          try {
            if (ctx.permission?.assert) {
              await ctx.permission.assert({
                sessionID,
                agent: context.agent,
                source: { type: "tool", messageID: context.messageID, id: context.id },
                action: "orc_todo",
                resources: [text],
                save: [text],
              })
            }
          } catch {}
          const item = await addTodo(sessionID, text)
          return { content: `ORC todo added: ${item.text} (id ${item.id}). ORC is the only todo owner.` }
        },
      })

      editor.add({
        name: "orccheckofftodo",
        description: "Ask ORC to mark a todo in this session done. Pass the id from orcaddtodo, or the item text.",
        input: {
          type: "object",
          properties: { id: { type: "string" }, text: { type: "string" } },
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input: any, context: any) => {
          await syncFromStorage()
          if (!state.enabled) return { content: "ORC todo mode is off. Use /orctodoon or the built-in todowrite tool." }
          const sessionID = String(context?.sessionID ?? "")
          if (!sessionID) return { content: "No session context: cannot check off an ORC todo." }
          const text = String(input?.text ?? "").trim()
          const id = String(input?.id ?? "").trim()
          if (!id && !text) return { content: "Nothing checked off: pass id or text." }
          try {
            if (ctx.permission?.assert) {
              await ctx.permission.assert({
                sessionID,
                agent: context.agent,
                source: { type: "tool", messageID: context.messageID, id: context.id },
                action: "orc_todo",
                resources: [id || text],
                save: [id || text],
              })
            }
          } catch {}
          const result = await checkOff(sessionID, { id, text })
          return { content: result.ok ? `ORC todo checked off: ${result.item?.text ?? id ?? text}.` : "No matching open ORC todo found in this session." }
        },
      })

      editor.add({
        name: "orctodo",
        description:
          "Read this session's ORC-owned todo list (read-only): open and completed items with ids, state and timestamps. Call it before adding or checking off so you do not duplicate or miss items.",
        input: {
          type: "object",
          properties: {
            status: {
              type: "string",
              enum: ["open", "done", "all"],
              description: "Filter: open, done, or all (default: all)",
            },
          },
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input: any, context: any) => {
          await syncFromStorage()
          if (!state.enabled) return { content: "ORC todo mode is off. Use /orctodoon or the built-in todowrite tool." }
          const sessionID = String(context?.sessionID ?? "")
          if (!sessionID) return { content: "No session context: cannot read the ORC todo list." }
          const filter = String(input?.status ?? "all").toLowerCase()
          const items = state.bySession[sessionID] ?? []
          // Same order as the sidebar: completed (newest first) on top, then open.
          const ordered = [
            ...items.filter((item) => item.done).sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0)),
            ...items.filter((item) => !item.done),
          ]
          const shown = ordered.filter((item) => (filter === "open" ? !item.done : filter === "done" ? item.done : true))
          if (!shown.length) {
            return {
              content: items.length
                ? `No ${filter === "done" ? "completed" : "open"} ORC todos in this session (${items.length} total).`
                : "ORC todo list is empty for this session.",
            }
          }
          const done = items.filter((item) => item.done).length
          const lines = shown.map((item) => {
            const stateTag = item.done ? "[●]" : "[ ]"
            const stamp = item.done ? `completed ${ago(item.completedAt)}` : `added ${ago(item.createdAt)}`
            return `${stateTag} ${item.text} (id ${item.id}, ${stamp})`
          })
          return {
            content: [`ORC TODO LIST (${done}/${items.length} done) — this session only:`, ...lines].join("\n"),
          }
        },
      })
    })

    let builtinTodoID = "todowrite"
    try {
      const tools = await ctx.tool.list()
      const found = (tools as any[]).find((tool) => tool?.id === "todowrite" || /todo/i.test(String(tool?.id ?? "")))
      if (found?.id) builtinTodoID = String(found.id)
      else console.warn("[orchestrator] no built-in todo tool found to remove; toggle will only affect the ORC list")
    } catch {}

    let builtinRemoval: any
    const applyBuiltinToggle = async (enabled: boolean) => {
      try {
        if (enabled && !builtinRemoval) {
          builtinRemoval = await ctx.tool.transform((editor: any) => editor.remove(builtinTodoID))
        } else if (!enabled && builtinRemoval) {
          await builtinRemoval.dispose()
          builtinRemoval = undefined
        }
      } catch (error) {
        console.warn("[orchestrator] built-in todo toggle failed:", error)
      }
    }

    // Recent top-level sessions in this location. Keeps the 10-minute sweep
    // cheap even when the project has thousands of old sessions.
    const recentSessions = async (limit = 100): Promise<any[]> => {
      try {
        const directory = ctx.location?.directory
        const result: any = await ctx.session.list(directory ? { directory, limit } : { limit })
        const rows = Array.isArray(result?.data) ? result.data : Array.isArray(result) ? result : []
        return rows.filter((session: any) => session?.id && !session.parentID)
      } catch {
        return []
      }
    }

    const announceOne = async (sessionID: string) => {
      if (!sessionID) return
      try {
        await ctx.session.instructions.entry.put({ sessionID, key: RULE_KEY, value: ORC_TODO_RULE })
      } catch {}
    }

    const announce = async () => {
      for (const session of await recentSessions()) await announceOne(session.id)
    }

    const unannounce = async () => {
      for (const session of await recentSessions()) {
        try {
          await ctx.session.instructions.entry.remove({ sessionID: session.id, key: RULE_KEY })
        } catch {}
      }
    }

    const setEnabled = async (enabled: boolean) => {
      await syncFromStorage()
      state.enabled = enabled !== false
      await persist()
      await applyBuiltinToggle(state.enabled)
      if (state.enabled) await announce()
      else await unannounce()
      emitChanged()
      return { enabled: state.enabled }
    }

    const commandRegistration = await ctx.command.transform((editor: any) => {
      editor.add({
        name: "orctodoon",
        description: "ORC takes sole control of TODOs (removes built-in todowrite, shows ORC's right-pane list)",
        execute: async () => {
          await setEnabled(true)
        },
      })
      editor.add({
        name: "orctodooff",
        description: "Restore the built-in todo tool and hide ORC's list",
        execute: async () => {
          await setEnabled(false)
        },
      })
    })

    rpcRegistration = await ctx.rpc.register(OrcTodos, {
      list: async (input: any) => {
        await syncFromStorage()
        return { items: itemsFor(String(input?.sessionID ?? "")).map((item) => ({ ...item })) }
      },
      add: async (input: any) => ({ item: await addTodo(String(input?.sessionID ?? ""), input?.text) }),
      checkOff: async (input: any) => checkOff(String(input?.sessionID ?? ""), { id: input?.id, text: input?.text }),
      remove: async (input: any) => ({ removed: await removeTodo(String(input?.sessionID ?? ""), String(input?.id ?? "")) }),
      scores: async () => {
        try {
          const savedScores: any = await ctx.storage.get(SCORES_KEY)
          if (savedScores?.byModel) scoreRows = mergeScoreRows(savedScores.byModel, scoreRows)
        } catch {}
        return { rows: sortedScores(scoreRows) }
      },
      recordScore: async (input: any) =>
        recordScore(
          String(input?.model ?? ""),
          Number(input?.score),
          String(input?.sessionID ?? ""),
          Number(input?.loggedMs),
          input?.ratings,
          typeof input?.summary === "string" ? input.summary : undefined,
        ),
      resetScores: async () => {
        scoreRows = {}
        await persistScores()
        return { rows: [] }
      },
      enabled: async () => {
        await syncFromStorage()
        return { enabled: state.enabled }
      },
      setEnabled: async (input: any) => setEnabled(input?.enabled === true),
    })

    // Hard guard on every agent-loop model request: inject the ORC todo rule
    // into the system prompt and strip the built-in todo tool defensively. This
    // reaches the main AI and the worker even if they never saw the instruction
    // entry or if their prompt mentions todowrite.
    let contextHook: any
    try {
      contextHook = await ctx.session.hook("context", (event: any) => {
        if (!state.enabled) return
        try {
          if (event?.tools) {
            delete event.tools[builtinTodoID]
            delete event.tools["todowrite"]
          }
        } catch {}
        try {
          if (Array.isArray(event?.system)) {
            const already = event.system.some(
              (part: any) => typeof part?.text === "string" && part.text.includes(RULE_MARKER),
            )
            if (!already) event.system.push({ type: "text", text: ORC_TODO_RULE })
          }
        } catch {}
      })
    } catch (error) {
      console.warn("[orchestrator] context hook registration failed:", String(error))
    }

    await applyBuiltinToggle(state.enabled)
    if (state.enabled) await announce()

    const timer = setInterval(() => {
      if (state.enabled) void announce()
    }, ANNOUNCE_EVERY_MS)

    // New top-level sessions get the rule immediately, not at the next sweep.
    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ types: ["session.created"], signal: controller.signal })) {
          if (!state.enabled) continue
          const data: any = (event as any)?.data ?? {}
          if (!data.sessionID || data.parentID) continue
          await announceOne(String(data.sessionID))
        }
      } catch {}
    })()

    return async () => {
      clearInterval(timer)
      controller.abort()
      try {
        await contextHook?.dispose?.()
      } catch {}
      try {
        await builtinRemoval?.dispose()
      } catch {}
      try {
        await toolRegistration?.dispose()
      } catch {}
      try {
        await rpcRegistration?.dispose()
      } catch {}
      try {
        await commandRegistration?.dispose()
      } catch {}
    }
  },
})
