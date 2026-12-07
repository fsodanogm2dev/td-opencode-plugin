/** Exercises the real panel visibility observer with controlled browser signals and a mock host. */
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test"

import type { Timers } from "../panel/controller.ts"
import type { Panel } from "../panel/main.ts"
import { connectMock, text, tick } from "./support/harness.ts"
import { PROJECT } from "./support/fixtures.ts"
import type { MockHost, ServiceAnswer } from "./support/mock-host.ts"

beforeAll(() => {
  GlobalRegistrator.register({ url: "https://panel.test/" })
  ;(globalThis as { __TD_STATUS_NO_AUTOSTART__?: boolean }).__TD_STATUS_NO_AUTOSTART__ = true
})
afterAll(async () => { await GlobalRegistrator.unregister() })

let panel: Panel | null = null
const restores: (() => void)[] = []
afterEach(() => {
  panel?.dispose()
  panel = null
  for (const restore of restores.splice(0).reverse()) restore()
})

const replace = (target: object, key: string, value: unknown) => {
  const original = Object.getOwnPropertyDescriptor(target, key)
  Object.defineProperty(target, key, { configurable: true, writable: true, value })
  restores.push(() => original ? Object.defineProperty(target, key, original) : Reflect.deleteProperty(target, key))
}

const clock = () => {
  const pending = new Set<() => void>()
  const delays: number[] = []
  const timers: Timers = {
    setTimeout: (run, ms) => { pending.add(run); delays.push(ms); return run },
    clearTimeout: (run) => pending.delete(run as () => void),
  }
  const next = () => { for (const run of pending) { pending.delete(run); run() } }
  return { timers, pending, next, delays }
}

const totals = (amount: number) => ({
  status: 200,
  body: JSON.stringify({ ok: true, data: {
    updatedAt: "2026-01-01T00:00:00.000Z", incomplete: false,
    testCompression: { appliedEvents: 1, estimatedSavedTokens: amount },
    skillPruning: { appliedEvents: 0, estimatedSavedTokens: 0 },
  } }),
})

const summaryCalls = (mock: MockHost) => mock.serviceCalls.filter((call) => call.path === "/jev-summary")
const setSummary = (mock: MockHost, answer: () => ServiceAnswer | Promise<ServiceAnswer>) =>
  mock.setService(({ path }) => path === "/jev-summary" ? answer() : { code: "NO_SERVICE" })

const start = async (timers: Timers, configure?: (root: HTMLElement) => void) => {
  const { startPanel } = await import("../panel/main.ts")
  document.body.innerHTML = '<main id="root"></main>'
  const root = document.getElementById("root") as HTMLElement
  configure?.(root)
  const { host, mock } = connectMock()
  panel = startPanel({ root, host, jevTimers: timers, connectTimeoutMs: 10_000, pollMs: 60_000 })
  return { root, mock }
}

const tab = (root: HTMLElement, id: "jev" | "setup") => root.querySelector<HTMLButtonElement>(`#tab-${id}`)!
const jev = (root: HTMLElement) => root.querySelector<HTMLElement>("#panel-jev")!
const visibility = (state: "hidden" | "visible") => {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state })
  document.dispatchEvent(new Event("visibilitychange"))
}

const installObserver = (paintVisibility = true, rejectPaint = false) => {
  let callback: IntersectionObserverCallback | undefined
  let observed: Element | undefined
  let disconnected = false
  const options: (IntersectionObserverInit | undefined)[] = []
  class Entry {}
  if (paintVisibility) Object.defineProperty(Entry.prototype, "isVisible", { get: () => false })
  class Observer {
    constructor(next: IntersectionObserverCallback, init?: IntersectionObserverInit) {
      options.push(init)
      if (rejectPaint && (init as IntersectionObserverInit & { trackVisibility?: boolean } | undefined)?.trackVisibility) throw new Error("unsupported")
      callback = next
    }
    observe(element: Element) { observed = element }
    disconnect() { disconnected = true }
  }
  replace(window, "IntersectionObserverEntry", Entry)
  replace(window, "IntersectionObserver", Observer)
  return {
    emit: (...states: { intersecting: boolean; visible: boolean }[]) => callback!(states.map((state) => ({
      target: observed!, isIntersecting: state.intersecting, isVisible: state.visible,
    } as unknown as IntersectionObserverEntry)), {} as IntersectionObserver),
    options,
    disconnected: () => disconnected,
  }
}

const painted = { intersecting: true, visible: true }
const paintFalse = { intersecting: true, visible: false }
const outside = { intersecting: false, visible: false }

test("an intersecting, unfocused panel refreshes even when paint visibility is false", async () => {
  const observer = installObserver()
  replace(document, "hasFocus", () => false)
  replace(document, "visibilityState", "visible")
  const { timers, pending, next, delays } = clock()
  const { root, mock } = await start(timers)
  setSummary(mock, () => totals(100))
  observer.emit(paintFalse)
  tab(root, "jev").click()
  await tick()
  expect(mock.serviceCalls).toHaveLength(0) // The selection survives until the host is ready.
  mock.ready(PROJECT)
  await tick()
  expect(summaryCalls(mock)).toHaveLength(1)
  expect(text(jev(root))).toContain("≈100")
  expect(pending.size).toBe(1)
  expect(delays).toEqual([5000])
  expect((observer.options[0] as IntersectionObserverInit & { trackVisibility?: boolean } | undefined)?.trackVisibility).not.toBe(true)
  setSummary(mock, () => totals(200))
  next()
  await tick()
  expect(summaryCalls(mock)).toHaveLength(2)
  expect(text(jev(root))).toContain("≈200")
  expect(delays).toEqual([5000, 5000])
  window.dispatchEvent(new Event("blur"))
  expect(pending.size).toBe(1)
  observer.emit(paintFalse)
  next()
  await tick()
  expect(summaryCalls(mock)).toHaveLength(3)
  observer.emit(outside)
  expect(pending.size).toBe(0)
  next()
  await tick()
  expect(summaryCalls(mock)).toHaveLength(3)
  observer.emit(painted)
  await tick()
  expect(summaryCalls(mock)).toHaveLength(4)
  panel!.dispose()
  panel = null
  expect(observer.disconnected()).toBe(true)
  expect(pending.size).toBe(0)
})

test("the latest intersection entry wins, and a non-intersecting selection does not read", async () => {
  const observer = installObserver()
  replace(document, "visibilityState", "visible")
  const { timers, pending } = clock()
  const { root, mock } = await start(timers)
  setSummary(mock, () => totals(100))
  mock.ready(PROJECT)
  observer.emit(painted, outside)
  tab(root, "jev").click()
  await tick()
  expect(mock.serviceCalls).toHaveLength(0)
  expect(pending.size).toBe(0)
  observer.emit(paintFalse)
  await tick()
  expect(summaryCalls(mock)).toHaveLength(1)
  expect(pending.size).toBe(1)
  tab(root, "setup").click()
  expect(pending.size).toBe(0)
  tab(root, "jev").click()
  await tick()
  expect(summaryCalls(mock)).toHaveLength(2)
  expect(pending.size).toBe(1)
})

test("intersection, document and tab changes discard stale replies and resume when visible", async () => {
  const observer = installObserver()
  replace(document, "visibilityState", "visible")
  const { timers, pending, next } = clock()
  const { root, mock } = await start(timers)
  let release: (() => void) | undefined
  setSummary(mock, () => new Promise((resolve) => { release = () => resolve(totals(5000)) }))
  mock.ready(PROJECT)
  observer.emit(painted)
  tab(root, "jev").click()
  await tick()
  expect(summaryCalls(mock)).toHaveLength(1)
  observer.emit(outside)
  release!()
  await tick()
  expect(text(jev(root))).not.toContain("≈5,000")
  expect(pending.size).toBe(0)

  observer.emit(painted)
  await tick()
  expect(summaryCalls(mock)).toHaveLength(2)
  observer.emit(outside)
  observer.emit(painted)
  setSummary(mock, () => totals(100))
  release!()
  await tick()
  expect(summaryCalls(mock)).toHaveLength(3)
  expect(text(jev(root))).toContain("≈100")
  expect(text(jev(root))).not.toContain("≈5,000")
  expect(pending.size).toBe(1)

  setSummary(mock, () => new Promise((resolve) => { release = () => resolve(totals(5000)) }))
  next()
  await tick()
  visibility("hidden")
  release!()
  await tick()
  expect(text(jev(root))).toContain("≈100")
  expect(pending.size).toBe(0)
  setSummary(mock, () => totals(200))
  visibility("visible")
  await tick()
  expect(summaryCalls(mock)).toHaveLength(5)
  expect(text(jev(root))).toContain("≈200")
  setSummary(mock, () => new Promise((resolve) => { release = () => resolve(totals(5000)) }))
  next()
  await tick()
  tab(root, "setup").click()
  release!()
  await tick()
  expect(text(jev(root))).toContain("≈200")
  expect(pending.size).toBe(0)
  setSummary(mock, () => totals(300))
  tab(root, "jev").click()
  await tick()
  expect(summaryCalls(mock)).toHaveLength(7)
  expect(text(jev(root))).toContain("≈300")
})

test.each(["document hidden", "non-intersecting", "tab switch", "dispose"] as const)(
  "an in-flight reply is discarded after %s",
  async (reason) => {
    const observer = installObserver()
    replace(document, "visibilityState", "visible")
    const { timers, pending } = clock()
    const { root, mock } = await start(timers)
    let release: (() => void) | undefined
    setSummary(mock, () => new Promise((resolve) => { release = () => resolve(totals(5000)) }))
    mock.ready(PROJECT)
    observer.emit(paintFalse)
    tab(root, "jev").click()
    await tick()
    expect(summaryCalls(mock)).toHaveLength(1)
    if (reason === "document hidden") visibility("hidden")
    if (reason === "non-intersecting") observer.emit(outside)
    if (reason === "tab switch") tab(root, "setup").click()
    if (reason === "dispose") { panel!.dispose(); panel = null }
    release!()
    await tick()
    expect(text(jev(root))).not.toContain("≈5,000")
    expect(pending.size).toBe(0)
    expect(summaryCalls(mock)).toHaveLength(1)
  },
)

test("a new selection waits for a stale reply before reading again", async () => {
  const observer = installObserver()
  replace(document, "visibilityState", "visible")
  const { timers, pending } = clock()
  const { root, mock } = await start(timers)
  let release: (() => void) | undefined
  setSummary(mock, () => new Promise((resolve) => { release = () => resolve(totals(5000)) }))
  mock.ready(PROJECT)
  observer.emit(paintFalse)
  tab(root, "jev").click()
  await tick()
  tab(root, "setup").click()
  setSummary(mock, () => totals(100))
  tab(root, "jev").click()
  await tick()
  expect(summaryCalls(mock)).toHaveLength(1)
  release!()
  await tick()
  expect(summaryCalls(mock)).toHaveLength(2)
  expect(text(jev(root))).toContain("≈100")
  expect(text(jev(root))).not.toContain("≈5,000")
  expect(pending.size).toBe(1)
})

test("paint signal changes do not interrupt an in-flight read or cause overlapping requests", async () => {
  const observer = installObserver()
  replace(document, "visibilityState", "visible")
  const { timers, pending } = clock()
  const { root, mock } = await start(timers)
  let release: (() => void) | undefined
  setSummary(mock, () => new Promise((resolve) => { release = () => resolve(totals(100)) }))
  mock.ready(PROJECT)
  observer.emit(paintFalse)
  tab(root, "jev").click()
  await tick()
  observer.emit(painted)
  await tick()
  expect(summaryCalls(mock)).toHaveLength(1)
  release!()
  await tick()
  expect(text(jev(root))).toContain("≈100")
  expect(pending.size).toBe(1)
})

test.each(["no paint support", "trackVisibility rejected"] as const)(
  "%s refreshes an intersecting panel without requiring focus",
  async (kind) => {
    const observer = installObserver(kind !== "no paint support", kind === "trackVisibility rejected")
    let focused = false
    replace(document, "hasFocus", () => focused)
    replace(document, "visibilityState", "visible")
    const { timers, pending, next } = clock()
    const { root, mock } = await start(timers)
    setSummary(mock, () => totals(100))
    mock.ready(PROJECT)
    observer.emit(painted)
    tab(root, "jev").click()
    await tick()
    expect(summaryCalls(mock)).toHaveLength(1)
    expect(text(jev(root))).toContain("≈100")
    expect(pending.size).toBe(1)
    window.dispatchEvent(new Event("blur"))
    next()
    await tick()
    expect(summaryCalls(mock)).toHaveLength(2)
    visibility("hidden")
    expect(pending.size).toBe(0)
    next()
    await tick()
    expect(summaryCalls(mock)).toHaveLength(2)
    visibility("visible")
    focused = true
    window.dispatchEvent(new Event("focus"))
    await tick()
    expect(summaryCalls(mock)).toHaveLength(3)
    expect(pending.size).toBe(1)
    tab(root, "setup").click()
    expect(pending.size).toBe(0)
    tab(root, "jev").click()
    await tick()
    expect(summaryCalls(mock)).toHaveLength(4)
    expect(pending.size).toBe(1)
  },
)

test("without IntersectionObserver, local geometry gates automatic reads and discards hidden results", async () => {
  replace(window, "IntersectionObserver", undefined)
  replace(document, "hasFocus", () => false)
  replace(document, "visibilityState", "visible")
  let left = window.innerWidth + 1
  let width = 200
  const { timers, pending, next } = clock()
  const { root, mock } = await start(timers, (element) => {
    element.getBoundingClientRect = () => ({ left, right: left + width, top: 0, bottom: 200, width, height: 200, x: left, y: 0, toJSON: () => ({}) })
  })
  let release: (() => void) | undefined
  setSummary(mock, () => new Promise((resolve) => { release = () => resolve(totals(5000)) }))
  mock.ready(PROJECT)
  tab(root, "jev").click()
  await tick()
  expect(mock.serviceCalls).toHaveLength(0)
  left = 0
  window.dispatchEvent(new Event("scroll"))
  await tick()
  expect(summaryCalls(mock)).toHaveLength(1)
  width = 0
  root.setAttribute("hidden", "")
  await tick()
  release!()
  await tick()
  expect(text(jev(root))).not.toContain("≈5,000")
  expect(pending.size).toBe(0)
  width = 200
  setSummary(mock, () => totals(100))
  root.removeAttribute("hidden")
  await tick()
  expect(summaryCalls(mock)).toHaveLength(2)
  expect(text(jev(root))).toContain("≈100")
  expect(pending.size).toBe(1)
  next()
  await tick()
  expect(summaryCalls(mock)).toHaveLength(3)
  tab(root, "setup").click()
  expect(pending.size).toBe(0)
})
