import { HostRequestError, type HostClient } from "@openchamber/sdk"
import type { Timers } from "./controller.ts"
import type { JevSavings, JevSummary } from "../service/jev-summary.ts"

export const JEV_POLL_MS = 5_000
export type JevReadError = "location" | "read" | "timeout"
export type JevRead = { ok: true; data: JevSummary } | { ok: false; reason: JevReadError }
export type JevViewState =
  | { kind: "loading" | "no-host" }
  | { kind: "ready"; data: JevSummary }
  | { kind: "error"; reason: JevReadError; previous: JevSummary | null }

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function readSavings(value: unknown): JevSavings | null {
  if (!record(value)) return null
  const { appliedEvents, estimatedSavedTokens } = value
  if (typeof appliedEvents !== "number" || !Number.isSafeInteger(appliedEvents) || appliedEvents < 0 ||
      typeof estimatedSavedTokens !== "number" || !Number.isSafeInteger(estimatedSavedTokens) || estimatedSavedTokens < 0 ||
      (appliedEvents === 0 && estimatedSavedTokens !== 0)) return null
  return { appliedEvents, estimatedSavedTokens }
}

export async function requestJevSummary(host: Pick<HostClient, "serviceRequest">): Promise<JevRead> {
  try {
    const result = await host.serviceRequest({ method: "GET", path: "/jev-summary" })
    if (result.body.length > 4096) return { ok: false, reason: "read" }
    const response: unknown = JSON.parse(result.body)
    if (result.status === 422 && record(response) && response.ok === false && record(response.error) &&
        response.error.code === "JEV_DATA_LOCATION_UNSUPPORTED") return { ok: false, reason: "location" }
    if (result.status === 200 && record(response) && response.ok === true && record(response.data)) {
      const { updatedAt, incomplete } = response.data
      const testCompression = readSavings(response.data.testCompression)
      const skillPruning = readSavings(response.data.skillPruning)
      if (testCompression && skillPruning && typeof updatedAt === "string" && typeof incomplete === "boolean" &&
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(updatedAt) && !Number.isNaN(Date.parse(updatedAt)) &&
          Number.isSafeInteger(testCompression.appliedEvents + skillPruning.appliedEvents) &&
          Number.isSafeInteger(testCompression.estimatedSavedTokens + skillPruning.estimatedSavedTokens)) {
        return { ok: true, data: { updatedAt, incomplete, testCompression, skillPruning } }
      }
    }
  } catch (error) {
    // SDK 2.7 bounds serviceRequest and drops its pending ID on timeout. Never show host error text.
    if (error instanceof HostRequestError && error.code === "HOST_TIMEOUT") return { ok: false, reason: "timeout" }
  }
  return { ok: false, reason: "read" }
}

export function createJevPoller(options: {
  request: () => Promise<JevRead>
  render: (state: JevViewState) => void
  timers: Timers
  pollMs?: number
}) {
  let active = false
  let running = false
  let disposed = false
  let generation = 0
  let timer: unknown = null
  let previous: JevSummary | null = null

  const clear = () => {
    if (timer !== null) options.timers.clearTimeout(timer)
    timer = null
  }

  const poll = async () => {
    if (!active || running || disposed) return
    const ticket = generation
    running = true
    let result: JevRead
    try {
      result = await options.request()
    } catch {
      result = { ok: false, reason: "read" }
    }
    running = false
    if (!active || disposed) return
    if (ticket !== generation) {
      // The SDK call cannot be cancelled. Wait for it, discard its result and only then start a fresh read.
      void poll()
      return
    }
    if (result.ok) {
      previous = result.data
      options.render({ kind: "ready", data: result.data })
    } else {
      options.render({ kind: "error", reason: result.reason, previous })
    }
    timer = options.timers.setTimeout(() => {
      timer = null
      void poll()
    }, options.pollMs ?? JEV_POLL_MS)
  }

  return {
    setActive: (show: boolean) => {
      if (disposed || active === show) return
      active = show
      generation += 1
      clear()
      if (!active) return
      if (!previous) options.render({ kind: "loading" })
      void poll()
    },
    noHost: () => options.render({ kind: "no-host" }),
    dispose: () => {
      disposed = true
      clear()
    },
  }
}

/** The host may keep the sandboxed frame mounted and hide it with CSS, without a page visibility event. */
export type ObservePanel = (root: HTMLElement, change: (visible: boolean) => void) => () => void
export const observePanel: ObservePanel = (root, change) => {
  const win = root.ownerDocument.defaultView
  if (!win) return () => {}
  type VisibilityOptions = IntersectionObserverInit & { trackVisibility: boolean; delay: number }
  const tracksPaint = typeof win.IntersectionObserverEntry !== "undefined" && "isVisible" in win.IntersectionObserverEntry.prototype
  let intersects = false
  const emit = () => change(intersects && (tracksPaint || win.document.hasFocus()))
  const observer = typeof win.IntersectionObserver === "function" ? new win.IntersectionObserver(([entry]) => {
    intersects = entry?.isIntersecting === true && (!tracksPaint || (entry as IntersectionObserverEntry & { isVisible?: boolean }).isVisible === true)
    emit()
  }, { trackVisibility: tracksPaint, delay: 100 } as VisibilityOptions) : null
  if (observer) observer.observe(root)
  else intersects = true
  // Without paint visibility, require focus in the extension. A hidden host frame may still have an intersecting box.
  if (!tracksPaint) {
    win.addEventListener("focus", emit)
    win.addEventListener("blur", emit)
    emit()
  }
  return () => {
    observer?.disconnect()
    win.removeEventListener("focus", emit)
    win.removeEventListener("blur", emit)
  }
}
