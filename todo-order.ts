// Pure ordering / index helpers for the ORC todo sidebar. Kept dependency-free
// so they can be smoke-tested without the TUI.

export type TodoLike = {
  id: string
  text: string
  done: boolean
  createdAt?: number
  completedAt?: number
}

/** Completed tasks, most recently completed first. */
export function doneTodos<T extends TodoLike>(items: T[]): T[] {
  return (items ?? [])
    .filter((item) => item?.done)
    .sort((a, b) => (b?.completedAt ?? 0) - (a?.completedAt ?? 0))
}

/** Open tasks in their original creation order. */
export function openTodos<T extends TodoLike>(items: T[]): T[] {
  return (items ?? []).filter((item) => !item?.done)
}

/**
 * What the sidebar actually renders.
 * - folded (showDone=false): only open tasks.
 * - unfolded (showDone=true): completed block first, then open tasks.
 */
export function visibleTodos<T extends TodoLike>(items: T[], showDone: boolean): T[] {
  return showDone ? [...doneTodos(items), ...openTodos(items)] : openTodos(items)
}

/**
 * Index in the visible list of the active task (first open item).
 * Falls back to 0 when everything is done (newest completion sits at the top
 * when unfolded; the list is empty when folded).
 */
export function activeTodoIndex<T extends TodoLike>(visible: T[]): number {
  const index = (visible ?? []).findIndex((item) => !item?.done)
  return index >= 0 ? index : 0
}
