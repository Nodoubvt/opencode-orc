import { Plugin } from "@opencode/plugin"
import { OrcTodos } from "./rpc"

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
const MAX_OPEN = 50
const MAX_TEXT = 200
const ANNOUNCE_EVERY_MS = 10 * 60 * 1000
const RULE_KEY = "orc/todo-rule"

const ORC_TODO_RULE = [
  "ORC TODO RULE (authoritative): The Orchestrator (ORC) is the ONLY one in charge of TODOs. There is no other todo authority.",
  "Each session has its own ORC todo list in its right pane. The main AI must never use the built-in `todowrite` tool; it routes todo requests to ORC with `orcaddtodo` (add an item) and `orccheckofftodo` (complete an item by id or text).",
  "ORC owns this session's todo list, decides what belongs on it, and checks items off only when the work is actually verified as done.",
].join(" ")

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

export default Plugin.define({
  id: "orchestrator.server",
  async setup(ctx: any) {
    let state: OrcTodoState = { enabled: true, bySession: {} }
    try {
      const saved = await ctx.storage.get(STATE_KEY)
      if (saved && typeof saved === "object") {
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
        state = { enabled: raw.enabled !== false, bySession }
      }
    } catch {}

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

    const itemsFor = (sessionID: string): OrcTodoItem[] => (state.bySession[sessionID] ??= [])

    const addTodo = async (sessionID: string, text: unknown): Promise<OrcTodoItem> => {
      const clean = String(text ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_TEXT)
      const items = itemsFor(sessionID)
      const existing = items.find((item) => !item.done && item.text.toLowerCase() === clean.toLowerCase())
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
      const item = itemsFor(sessionID).find(
        (entry) => !entry.done && (id ? entry.id === id : entry.text.toLowerCase() === text || entry.text.toLowerCase().includes(text)),
      )
      if (!item) return { ok: false }
      item.done = true
      item.completedAt = Date.now()
      await persist()
      emitChanged()
      return { ok: true, item }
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

    const allSessions = async (): Promise<any[]> => {
      const out: any[] = []
      try {
        let cursor: any
        const directory = ctx.location?.directory
        for (let page = 0; page < 20; page++) {
          const result: any = await ctx.session.list(cursor ? { ...cursor, limit: 100 } : directory ? { directory, limit: 100 } : { limit: 100 })
          const rows = Array.isArray(result?.data) ? result.data : Array.isArray(result) ? result : []
          out.push(...rows)
          cursor = result?.cursor?.next
          if (!cursor) break
        }
      } catch {}
      return out
    }

    const announce = async () => {
      for (const session of await allSessions()) {
        if (!session?.id || session.parentID) continue
        try {
          await ctx.session.instructions.entry.put({ sessionID: session.id, key: RULE_KEY, value: ORC_TODO_RULE })
        } catch {}
      }
    }

    const unannounce = async () => {
      for (const session of await allSessions()) {
        if (!session?.id || session.parentID) continue
        try {
          await ctx.session.instructions.entry.remove({ sessionID: session.id, key: RULE_KEY })
        } catch {}
      }
    }

    const setEnabled = async (enabled: boolean) => {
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
      list: async (input: any) => ({ items: itemsFor(String(input?.sessionID ?? "")).map((item) => ({ ...item })) }),
      add: async (input: any) => ({ item: await addTodo(String(input?.sessionID ?? ""), input?.text) }),
      checkOff: async (input: any) => checkOff(String(input?.sessionID ?? ""), { id: input?.id, text: input?.text }),
      enabled: async () => ({ enabled: state.enabled }),
      setEnabled: async (input: any) => setEnabled(input?.enabled === true),
    })

    await applyBuiltinToggle(state.enabled)
    if (state.enabled) await announce()

    const timer = setInterval(() => {
      if (state.enabled) void announce()
    }, ANNOUNCE_EVERY_MS)

    const controller = new AbortController()
    try {
      void ctx.event.subscribe({ types: ["session.created"], signal: controller.signal })
    } catch {}

    return async () => {
      clearInterval(timer)
      controller.abort()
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
