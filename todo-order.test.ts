import { expect, test } from "bun:test"
import { activeTodoIndex, doneTodos, isDuplicateTodoText, openTodos, todoWords, visibleTodos } from "./todo-order"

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
