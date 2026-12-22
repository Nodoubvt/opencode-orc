import { expect, test } from "bun:test"
import { activeTodoIndex, doneTodos, isDuplicateTodoText, openTodos, scoreCadence, todoWords, visibleTodos } from "./todo-order"
import { accumulateLoggedTime, formatLoggedTime, isBetterScore, nextRunningAverage, weightedScore } from "./todo-cadence"

const items = [
  { id: "a", text: "A open", done: false, createdAt: 1 },
  { id: "b", text: "B done early", done: true, createdAt: 2, completedAt: 100 },
  { id: "c", text: "C open", done: false, createdAt: 3 },
  { id: "d", text: "D done late", done: true, createdAt: 4, completedAt: 200 },
]

test("folded (default): visible = open tasks only, active = first open at index 0", () => {
  const v = visibleTodos(items, false)
  expect(v.map((i) => i.id)).toEqual(["a", "c"])
  expect(activeTodoIndex(v)).toBe(0)
})

test("unfolded: completed block first (newest completion first), active index points at first open after it", () => {
  const v = visibleTodos(items, true)
  expect(v.map((i) => i.id)).toEqual(["d", "b", "a", "c"])
  expect(activeTodoIndex(v)).toBe(2)
  expect(v[activeTodoIndex(v)].id).toBe("a")
})

test("all done: folded is empty; unfolded active index is 0 (newest completion)", () => {
  const allDone = items.filter((i) => i.done)
  expect(visibleTodos(allDone, false)).toEqual([])
  const v = visibleTodos(allDone, true)
  expect(v.map((i) => i.id)).toEqual(["d", "b"])
  expect(activeTodoIndex(v)).toBe(0)
})

test("no completions: unfolding changes nothing; doneTodos is empty", () => {
  const openOnly = items.filter((i) => !i.done)
  const v = visibleTodos(openOnly, true)
  expect(v.map((i) => i.id)).toEqual(["a", "c"])
  expect(activeTodoIndex(v)).toBe(0)
  expect(doneTodos(openOnly)).toEqual([])
  expect(openTodos(items).map((i) => i.id)).toEqual(["a", "c"])
})

test("completing the active item moves it into the completed block and advances the active index to the next open", () => {
  const after = items.map((i) => (i.id === "a" ? { ...i, done: true, completedAt: 300 } : i))
  const folded = visibleTodos(after, false)
  expect(folded.map((i) => i.id)).toEqual(["c"])
  expect(activeTodoIndex(folded)).toBe(0)

  const unfolded = visibleTodos(after, true)
  expect(unfolded.map((i) => i.id)).toEqual(["a", "d", "b", "c"])
  expect(activeTodoIndex(unfolded)).toBe(3)
  expect(unfolded[activeTodoIndex(unfolded)].id).toBe("c")
})

test("near-duplicate todo wording is detected (real MotorFX duplicate pair)", () => {
  const original = "Measure MotorFX warm local-llama cleanup latency (equivalent of other setup 81ms)"
  const paraphrased = "Measure MotorFX warm local-llama cleanup latency vs 81ms setup baseline"
  expect(isDuplicateTodoText(original, paraphrased)).toBe(true)
  expect(isDuplicateTodoText(original, original.toLowerCase())).toBe(true)
  expect(isDuplicateTodoText("Fix build", "Fix build output")).toBe(true)
  expect(todoWords(original)).toContain("motorfx")
})

test("different tasks are not treated as duplicates", () => {
  expect(isDuplicateTodoText("Add tests for parser", "Add tests for lexer")).toBe(false)
  expect(isDuplicateTodoText("Step 1 — orientation and repo check", "Step 2 — read the failing test output")).toBe(false)
  expect(isDuplicateTodoText("Stretch Clerk panel up to top of script frame", "Clerk rich messages: emoji + graphical glyph fonts render in panel")).toBe(false)
  expect(isDuplicateTodoText("", "anything")).toBe(false)
})

test("shared score sheet: only a strictly higher score replaces the record", () => {
  expect(isBetterScore(undefined, 1)).toBe(true)
  expect(isBetterScore(87, 88)).toBe(true)
  expect(isBetterScore(87, 87)).toBe(false)
  expect(isBetterScore(87, 42)).toBe(false)
})

test("shared score sheet: scores are unbounded — above 100 still replaces", () => {
  expect(isBetterScore(100, 101)).toBe(true)
  expect(isBetterScore(82, 150)).toBe(true)
  expect(isBetterScore(150, 150)).toBe(false)
  expect(isBetterScore(150, 120)).toBe(false)
})

test("logged time carries over across sessions and never double-counts a session", () => {
  const first = accumulateLoggedTime({}, "ses-a", 30 * 60_000)
  expect(first.row.loggedMs).toBe(30 * 60_000)
  expect(first.addedMs).toBe(30 * 60_000)
  const repeat = accumulateLoggedTime(first.row, "ses-a", 30 * 60_000)
  expect(repeat.addedMs).toBe(0)
  expect(repeat.row.loggedMs).toBe(30 * 60_000)
  const grew = accumulateLoggedTime(repeat.row, "ses-a", 45 * 60_000)
  expect(grew.addedMs).toBe(15 * 60_000)
  const other = accumulateLoggedTime(grew.row, "ses-b", 10 * 60_000)
  expect(other.row.loggedMs).toBe(55 * 60_000)
})

test("logged time formats as hours/minutes", () => {
  expect(formatLoggedTime(3 * 60 * 60_000 + 43 * 60_000)).toBe("3hr 43min")
  expect(formatLoggedTime(5 * 60_000)).toBe("5min")
  expect(formatLoggedTime(0)).toBe("0min")
})

test("shared score is a running average and can drop after a weaker report", () => {
  const first = nextRunningAverage(undefined, 0, 100)
  expect(first).toEqual({ average: 100, count: 1 })
  const second = nextRunningAverage(first.average, first.count, 60)
  expect(second).toEqual({ average: 80, count: 2 })
  const third = nextRunningAverage(second.average, second.count, 40)
  expect(third).toEqual({ average: 66.7, count: 3 })
})

test("rubric: a full 20/20 card scores 100, ratings above 20 exceed it, floor is 1", () => {
  const cats: Array<readonly [string, number]> = [["a", 1], ["b", 3]]
  expect(weightedScore({ a: 20, b: 20 }, cats, 4)).toBe(100)
  expect(weightedScore({ a: 10, b: 10 }, cats, 4)).toBe(50)
  expect(weightedScore({ a: 30, b: 20 }, cats, 4)).toBe(112.5)
  expect(weightedScore({ a: 0, b: 20 }, cats, 4)).toBe(76.3)
  expect(weightedScore({ a: 0, b: 0 }, cats, 4)).toBe(5)
  expect(weightedScore({}, cats, 4)).toBe(null)
})

test("score cadence: first active tick evaluates immediately (does not wait 15 min)", () => {
  const first = scoreCadence({ last: undefined, now: 1_000_000, active: true, intervalMs: 900_000 })
  expect(first.evaluate).toBe(true)
  expect(first.last).toBe(1_000_000)
})

test("score cadence: after the first score it waits 15 min wall-clock, then evaluates on the next active tick", () => {
  const last = 1_000_000
  const early = scoreCadence({ last, now: last + 899_999, active: true, intervalMs: 900_000 })
  expect(early.evaluate).toBe(false)
  expect(early.last).toBe(last)
  const due = scoreCadence({ last, now: last + 900_000, active: true, intervalMs: 900_000 })
  expect(due.evaluate).toBe(true)
  expect(due.last).toBe(last + 900_000)
})

test("score cadence: idle never evaluates and never resets the cadence; next active tick after 15 min evaluates", () => {
  const never = scoreCadence({ last: undefined, now: 1_000_000, active: false, intervalMs: 900_000 })
  expect(never.evaluate).toBe(false)
  expect(never.last).toBeUndefined()

  const last = 1_000_000
  // 20 minutes idle: no evaluation, and `last` stays untouched (not reset to now)
  const idle = scoreCadence({ last, now: last + 20 * 60_000, active: false, intervalMs: 900_000 })
  expect(idle.evaluate).toBe(false)
  expect(idle.last).toBe(last)
  // first active tick after idle: 20 min >= 15 min wall-clock since last score -> evaluates
  const resume = scoreCadence({ last: idle.last, now: last + 20 * 60_000, active: true, intervalMs: 900_000 })
  expect(resume.evaluate).toBe(true)
  expect(resume.last).toBe(last + 20 * 60_000)
})
