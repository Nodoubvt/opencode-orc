// Pure cadence decision for the periodic ORC worker evaluation (unbounded score, no 100 cap).
// Lives in its own module so /orcon's module-cache reload never mixes a fresh
// impl with a stale cached todo-order.ts.
/** Only a strictly higher score replaces the shared best-per-model record. */
export function isBetterScore(previous: number | undefined, next: number): boolean {
  return !Number.isFinite(previous) || next > (previous as number)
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
