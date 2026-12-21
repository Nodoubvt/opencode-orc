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

/**
 * Cadence decision for the periodic worker evaluation (score 1-100).
 * - idle (active=false): never evaluate, and NEVER forget/reset `last`
 * - active with no prior evaluation (last === undefined): evaluate immediately
 * - active once >= intervalMs (wall-clock) since the last evaluation: evaluate
 * - active before the interval has elapsed: wait
 */
export function scoreCadence(input: {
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

const TODO_STOP_WORDS = new Set([
  "the", "a", "an", "to", "for", "of", "and", "or", "in", "on", "with", "at", "by",
  "is", "be", "it", "this", "that", "as", "vs", "versus", "from",
])

/** Significant lowercase words of a todo text (for near-duplicate matching). */
export function todoWords(text: string): string[] {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0 && !TODO_STOP_WORDS.has(word))
}

/**
 * True when two todo texts describe the same task, even if worded differently
 * (e.g. "Measure warm cleanup latency (81ms setup)" vs
 * "Measure warm cleanup latency vs 81ms setup baseline").
 */
export function isDuplicateTodoText(a: string, b: string): boolean {
  const left = String(a ?? "").trim().toLowerCase()
  const right = String(b ?? "").trim().toLowerCase()
  if (!left || !right) return false
  if (left === right) return true
  const aw = todoWords(a)
  const bw = todoWords(b)
  if (!aw.length || !bw.length) return false
  const aj = aw.join(" ")
  const bj = bw.join(" ")
  if (aj === bj || aj.includes(bj) || bj.includes(aj)) return true
  const bSet = new Set(bw)
  const common = aw.filter((word) => bSet.has(word)).length
  if (!common) return false
  const jaccard = common / (aw.length + bw.length - common)
  const overlap = common / Math.min(aw.length, bw.length)
  return jaccard >= 0.6 || overlap >= 0.8
}
