/**
 * Panel entry. Connects to OpenChamber and follows the current location.
 *
 * It reads that location's saved plugin report. It never writes files. Only when the user selects
 * Check models now, it sends one `POST /model-check` to this extension's service and then reads the
 * saved report again until the plugin answers. It never checks on open, on a timer, or on a poll;
 * the plugin's own automatic check is unchanged. It never sends prompts or changes sessions.
 */
import { connectHost, type HostClient } from "@openchamber/sdk"
import { applyHostReady } from "@openchamber/sdk/ui"

import { createController, type CheckRequester, type Controller, type Timers } from "./controller.ts"
import { createCheckRequester } from "./model-check.ts"
import { createView, type View } from "./view.ts"

/** How often the panel reads the report again while it is open and visible. */
export const POLL_MS = 30_000
/** How long the panel waits for OpenChamber's first message. */
export const CONNECT_TIMEOUT_MS = 5_000

export type StartOptions = {
  root: HTMLElement
  host?: HostClient
  win?: Window
  pollMs?: number
  connectTimeoutMs?: number
  /** Test seam for the clock. */
  now?: () => number
  /** Test seam: replaces the `POST /model-check` request. */
  requestCheck?: CheckRequester
  /** Test seams for the check's report polling. */
  checkPollMs?: number
  checkTimeoutMs?: number
  timers?: Timers
}

export type Panel = {
  controller: Controller
  view: View
  dispose: () => void
}

export const startPanel = (options: StartOptions): Panel => {
  const win = options.win ?? window
  const doc = win.document
  let locale = "en"
  let disposed = false

  // `controller` is assigned right below; the view only calls back on a click.
  let controller: Controller
  const embedded = win.parent !== win
  const host = options.host ?? connectHost()
  const requestCheck = options.requestCheck ?? createCheckRequester({ serviceRequest: (request) => host.serviceRequest(request) })
  const view = createView({
    root: options.root,
    onReload: () => controller.reload(),
    onCheck: () => controller.checkNow(),
    locale: () => locale,
    ...(options.now ? { now: options.now } : {}),
  })
  controller = createController({
    reader: { readFile: (path) => host.readFile(path) },
    onChange: (state, cause) => view.render(state, cause),
    requestCheck,
    onCheckChange: (check) => view.renderCheck(check),
    ...(options.checkPollMs !== undefined ? { checkPollMs: options.checkPollMs } : {}),
    ...(options.checkTimeoutMs !== undefined ? { checkTimeoutMs: options.checkTimeoutMs } : {}),
    ...(options.timers ? { timers: options.timers } : {}),
    ...(options.now ? { now: options.now } : {}),
  })
  view.render(controller.state(), "host")

  let ready = false
  const connectTimer = win.setTimeout(() => {
    if (!ready && !disposed) controller.noHost(embedded ? "no-answer" : "not-embedded")
  }, options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS)
  if (!embedded && !options.host) {
    win.clearTimeout(connectTimer)
    controller.noHost("not-embedded")
  }

  const stopReady = host.onReady((ctx) => {
    applyHostReady(ctx, doc.documentElement)
    locale = ctx.locale || "en"
    ready = true
    win.clearTimeout(connectTimer)
    // `onDirectory` also fires for each snapshot; the controller ignores a repeat.
    controller.setDirectory(ctx.directory)
  })
  const stopDirectory = host.onDirectory((next) => {
    if (!ready) return
    controller.setDirectory(next)
  })

  const visible = () => doc.visibilityState !== "hidden"
  const poll = win.setInterval(() => {
    if (!visible() || !ready) return
    controller.reload({ quiet: true })
    view.tick()
  }, options.pollMs ?? POLL_MS)

  const onVisibility = () => {
    if (visible() && ready) {
      controller.reload({ quiet: true })
      view.tick()
    }
  }
  doc.addEventListener("visibilitychange", onVisibility)

  const dispose = () => {
    if (disposed) return
    disposed = true
    win.clearTimeout(connectTimer)
    win.clearInterval(poll)
    doc.removeEventListener("visibilitychange", onVisibility)
    stopReady()
    stopDirectory()
    controller.dispose()
    // The view stays on screen as it is; only the controller stops.
    host.dispose()
  }
  win.addEventListener("pagehide", dispose, { once: true })

  return { controller, view, dispose }
}

const root = typeof document !== "undefined" ? document.getElementById("root") : null
if (root && !(globalThis as { __TD_STATUS_NO_AUTOSTART__?: boolean }).__TD_STATUS_NO_AUTOSTART__) {
  startPanel({ root })
}
