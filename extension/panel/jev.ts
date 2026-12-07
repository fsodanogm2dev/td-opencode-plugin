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

/** The host may keep the sandboxed frame mounted without a page visibility event. */
export type ObservePanel = (root: HTMLElement, change: (visible: boolean) => void) => () => void
export const observePanel: ObservePanel = (root, change) => {
  const win = root.ownerDocument.defaultView
  if (!win) return () => {}
  if (typeof win.IntersectionObserver === "function") {
    // Paint visibility can be false for a visible frame; focus also does not establish visibility.
    // An opacity-hidden host frame can still intersect and continue polling.
    const observer = new win.IntersectionObserver((entries) => {
      const latest = entries.filter((entry) => entry.target === root).at(-1)
      if (latest) change(latest.isIntersecting)
    })
    observer.observe(root)
    return () => observer.disconnect()
  }

  // Fallback geometry is local to this frame; it cannot detect host-side opacity or clipping.
  const refresh = () => {
    const rect = root.getBoundingClientRect()
    change(root.isConnected && win.innerWidth > 0 && win.innerHeight > 0 && rect.width > 0 && rect.height > 0 &&
      rect.right > 0 && rect.bottom > 0 && rect.left < win.innerWidth && rect.top < win.innerHeight)
  }
  win.addEventListener("resize", refresh)
  win.addEventListener("scroll", refresh, true)
  win.document.addEventListener("visibilitychange", refresh)
  const mutations = typeof win.MutationObserver === "function" ? new win.MutationObserver(refresh) : null
  mutations?.observe(win.document.documentElement, { attributes: true, childList: true, subtree: true })
  refresh()
  return () => {
    mutations?.disconnect()
    win.removeEventListener("resize", refresh)
    win.removeEventListener("scroll", refresh, true)
    win.document.removeEventListener("visibilitychange", refresh)
  }
}
