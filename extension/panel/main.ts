/**
 * Panel entry. Connects to OpenChamber and follows the current location.
 *
 * It reads that location's saved plugin report without writing files directly. Only when the user selects
 * Check models now, it sends one `POST /model-check` to this extension's service and then reads the
 * saved report again until the plugin answers. It never checks on open, on a timer, or on a poll;
 * the plugin's own automatic check is unchanged. The Jev tab reads while its frame intersects and the document is visible.
 * Only Save settings sends `POST /jev-settings`.
 * The panel never sends prompts or changes sessions.
 */
import { connectHost, type HostClient } from "@openchamber/sdk"
import { applyHostReady } from "@openchamber/sdk/ui"

import { createController, type CheckRequester, type Controller, type Timers } from "./controller.ts"
import { mountJevSettings } from "./jev-settings.ts"
import { createJevView } from "./jev-view.ts"
import { createJevPoller, observePanel, requestJevSummary, type ObservePanel } from "./jev.ts"
import { createCheckRequester } from "./model-check.ts"
import { mountStatusTabs, type StatusTab } from "./tabs.ts"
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
  /** Test seams for the visibility gate and poll clock. */
  observePanel?: ObservePanel
  jevTimers?: Timers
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
  let ready = false
  let activeTab: StatusTab = "setup"
  let panelVisible = false
  const visible = () => doc.visibilityState !== "hidden"

  // `controller` is assigned right below; the view only calls back on a click.
  let controller: Controller
  const embedded = win.parent !== win
  const host = options.host ?? connectHost()
  const requestCheck = options.requestCheck ?? createCheckRequester({ serviceRequest: (request) => host.serviceRequest(request) })
  const setupPanel = doc.createElement("div")
  const jevPanel = doc.createElement("div")
  const view = createView({
    root: setupPanel,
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
  const jevView = createJevView(jevPanel, () => locale)
  const settings = mountJevSettings(jevView.settings, host)
  const jev = createJevPoller({
    request: () => requestJevSummary(host),
    render: jevView.render,
    timers: options.jevTimers ?? {
      setTimeout: (run, ms) => win.setTimeout(run, ms),
      clearTimeout: (handle) => win.clearTimeout(handle as number),
    },
  })
  const syncJev = () => {
    const active = ready && activeTab === "jev" && panelVisible && visible()
    jev.setActive(active)
    settings.setActive(active)
  }
  const tabs = mountStatusTabs(options.root, { setup: setupPanel, jev: jevPanel }, (next) => {
    activeTab = next
    syncJev()
  })
  const stopVisibility = (options.observePanel ?? observePanel)(options.root, (next) => {
    panelVisible = next
    syncJev()
  })

  const connectTimer = win.setTimeout(() => {
    if (!ready && !disposed) {
      controller.noHost(embedded ? "no-answer" : "not-embedded")
      jev.noHost()
      settings.noHost()
    }
  }, options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS)
  if (!embedded && !options.host) {
    win.clearTimeout(connectTimer)
    controller.noHost("not-embedded")
    jev.noHost()
    settings.noHost()
  }

  const stopReady = host.onReady((ctx) => {
    applyHostReady(ctx, doc.documentElement)
    locale = ctx.locale || "en"
    ready = true
    win.clearTimeout(connectTimer)
    // `onDirectory` also fires for each snapshot; the controller ignores a repeat.
    controller.setDirectory(ctx.directory)
    syncJev()
  })
  const stopDirectory = host.onDirectory((next) => {
    if (!ready) return
    controller.setDirectory(next)
  })

  const poll = win.setInterval(() => {
    if (!visible() || !ready) return
    controller.reload({ quiet: true })
    view.tick()
    void settings.refresh()
  }, options.pollMs ?? POLL_MS)

  const onVisibility = () => {
    syncJev()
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
    win.removeEventListener("pagehide", dispose)
    stopVisibility()
    stopReady()
    stopDirectory()
    controller.dispose()
    jev.dispose()
    settings.dispose()
    tabs.dispose()
    host.dispose()
  }
  win.addEventListener("pagehide", dispose, { once: true })

  return { controller, view, dispose }
}

const root = typeof document !== "undefined" ? document.getElementById("root") : null
if (root && !(globalThis as { __TD_STATUS_NO_AUTOSTART__?: boolean }).__TD_STATUS_NO_AUTOSTART__) {
  startPanel({ root })
}
