// Pure cadence decision for the periodic ORC worker evaluation (unbounded score, no 100 cap).
// Lives in its own module so /orcon's module-cache reload never mixes a fresh
// impl with a stale cached todo-order.ts.
/** Only a strictly higher score replaces the shared best-per-model record. */
export function isBetterScore(previous: number | undefined, next: number): boolean {
  return !Number.isFinite(previous) || next > (previous as number)
}

export type LoggedTimeRow = {
  loggedMs?: number
  seen?: Record<string, number>
}

/**
 * Carry a model's total logged time across sessions. `durationMs` is the current
 * session's elapsed time; only the increase since the last observation is added,
 * so repeated evaluations of the same session never double-count.
 */
export function accumulateLoggedTime<T extends LoggedTimeRow>(
  row: T,
  sessionID: string,
  durationMs: number,
): { row: T; addedMs: number } {
  const seen = { ...(row.seen ?? {}) }
  const duration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0
  let addedMs = 0
  if (duration > 0) {
    addedMs = Math.max(0, duration - (seen[sessionID] ?? 0))
    if (addedMs > 0) seen[sessionID] = duration
  }
  return { row: { ...row, loggedMs: (row.loggedMs ?? 0) + addedMs, seen }, addedMs }
}

export function formatLoggedTime(ms: number): string {
  const totalMin = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 60_000))
  const hours = Math.floor(totalMin / 60)
  const minutes = totalMin % 60
  return hours > 0 ? `${hours}hr ${minutes}min` : `${minutes}min`
}

export function scoreCadence(input: {
  last: number | undefined
  now: number
  active: boolean
  intervalMs: number
}): { evaluate: boolean; last: number | undefined } {
  // Idle: never evaluate and never reset/forget the last score time.
  if (!input.active) return { evaluate: false, last: input.last }
  // First active tick (no prior evaluation): evaluate immediately.
  // After that wait the full interval (wall-clock, idle never resets it).
  if (input.last !== undefined && input.now - input.last < input.intervalMs) {
    return { evaluate: false, last: input.last }
  }
  return { evaluate: true, last: input.now }
}
