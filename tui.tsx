import { Plugin } from "@opencode/plugin/tui"
import { createRoot, getOwner, runWithOwner } from "solid-js"
import { fileURLToPath, pathToFileURL } from "node:url"
import { OrcTodos } from "./rpc"

// Orchestrator loader shell: owns /orcon and /orcoff. The supervisor implementation lives in
// orchestrator.impl.tsx and is imported fresh on every load, so source edits take effect
// without restarting OpenCode. /orcoff disposes the whole implementation generation.

let disposeInstance: (() => void) | null = null
let generation = 0
let loading: Promise<void> | null = null

const implPath = fileURLToPath(new URL("./orchestrator.impl.tsx", import.meta.url))

export default Plugin.define({
  id: "orchestrator",
  setup(ctx: any) {
    // Solid owner that carries the host's keymap context. getOwner() in plugin setup is
    // null (the API falls back to the host owner only when caller is null), so capture
    // the owner from inside the keymap layer factory, which runs under the host's root.
    let owner: any = null

    const toast = (message: string, variant: "info" | "success" | "warning" | "error" = "info") => {
      try {
        ctx.ui.toast.show({ message, variant })
      } catch {}
    }

    const setTodoMode = (enabled: boolean, label: string) => {
      void (async () => {
        try {
          const orc = ctx.client.rpc(OrcTodos)
          await orc.setEnabled({ enabled })
          toast(label, "success")
        } catch (error) {
          toast(`ORC todo toggle failed: ${String(error)}`, "error")
        }
      })()
    }

    const teardown = () => {
      const dispose = disposeInstance
      disposeInstance = null
      if (!dispose) return
      try {
        dispose()
      } catch {}
    }

    const unload = (announce = true) => {
      generation++
      teardown()
      if (announce) toast("ORC unloaded — /orcon to reload from source")
    }

    const reload = (announce: false | "startup" | "reload" = "reload"): Promise<void> => {
      const run = async () => {
        generation++
        const at = generation
        try {
          // Bun keeps ESM modules in require.cache too. Clear the WHOLE plugin
          // directory (impl + helper modules like todo-order.ts / rpc.ts), not just
          // orchestrator.impl.tsx, so a reload never mixes a fresh impl with a stale
          // cached helper ("Export named 'scoreCadence' not found in module ...").
          try {
            const dir = fileURLToPath(new URL("./", import.meta.url)).replace(/\\/g, "/").toLowerCase()
            for (const key of Object.keys(require.cache)) {
              const normalized = String(key).replace(/\\/g, "/").toLowerCase()
              if (normalized.startsWith(dir)) {
                try {
                  delete require.cache[key]
                } catch {}
              }
            }
          } catch {}
          const impl = await import(pathToFileURL(implPath).href)
          if (generation !== at) return
          const factory = (impl as any)?.default
          if (typeof factory !== "function") throw new Error("orchestrator.impl.tsx has no default export")
          teardown()
          let info:
            | {
                agents?: { state: string; chars: number }
                history?: { state: string; chars: number }
                summary?: { agents?: string; history?: string }
              }
            | undefined
          const capture = (cleanup: any) => {
            info = cleanup?.orcRead
            return cleanup
          }
          if (owner) {
            runWithOwner(owner, () => {
              createRoot((dispose) => {
                const cleanup = capture(factory(ctx))
                disposeInstance = () => {
                  try {
                    cleanup?.()
                  } catch {}
                  dispose()
                }
              })
            })
          } else {
            const cleanup = capture(factory(ctx))
            disposeInstance = () => {
              try {
                cleanup?.()
              } catch {}
            }
          }
          if (announce) {
            const fmt = (name: string, status?: { state: string; chars: number }) => {
              if (!status) return `${name} — not found`
              if (status.state === "created") return `${name} ✓ created (${status.chars} chars)`
              if (status.state === "read") return `${name} ✓ read (${status.chars} chars)`
              return `${name} — not found`
            }
            const prefix = announce === "startup" ? "ORC started" : "ORC reloaded"
            const lines = [`${prefix} · ${fmt(".orcAgents.md", info?.agents)} · ${fmt(".orchistory", info?.history)}`]
            if (info?.summary?.agents) lines.push(`Agents: ${info.summary.agents}`)
            if (info?.summary?.history) lines.push(`History: ${info.summary.history}`)
            toast(lines.join("\n"), "success")
          }
        } catch (error) {
          teardown()
          toast(`ORC reload failed: ${String(error)}`, "error")
        }
      }
      loading = (loading ?? Promise.resolve()).then(run, run)
      return loading
    }

    ctx.keymap.layer(() => {
      if (!owner) {
        const current = getOwner()
        if (current) owner = current
      }
      return {
      mode: "global",
      commands: [
        {
          id: "orchestrator.off",
          title: "Orchestrator: unload plugin",
          group: "Orchestrator",
          palette: true,
          slash: { name: "orcoff" },
          run: () => unload(),
        },
        {
          id: "orchestrator.on",
          title: "Orchestrator: reload plugin from source",
          group: "Orchestrator",
          palette: true,
          slash: { name: "orcon" },
          run: () => void reload(),
        },
        {
          id: "orchestrator.todo.on",
          title: "Orchestrator: ORC takes control of TODOs",
          group: "Orchestrator",
          palette: true,
          slash: { name: "orctodoon" },
          run: () => setTodoMode(true, "ORC is now the only TODO owner — built-in todowrite disabled"),
        },
        {
          id: "orchestrator.todo.off",
          title: "Orchestrator: restore the built-in todo list",
          group: "Orchestrator",
          palette: true,
          slash: { name: "orctodooff" },
          run: () => setTodoMode(false, "Built-in todowrite restored — ORC todo list hidden"),
        },
      ],
      }
    })

    // Start loaded so supervision resumes on launch exactly as before the split,
    // and report (startup report) which ORC files were read or created.
    void reload("startup")

    return () => {
      unload(false)
    }
  },
})
