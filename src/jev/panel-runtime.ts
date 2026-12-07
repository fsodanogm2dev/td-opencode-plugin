import type { Plugin } from "@opencode/plugin"
import type { Logger } from "../log.ts"
import { setupJev, type JevDeps } from "./index.ts"
import { DEFAULT_JEV_BASE_URL, type JevOptions } from "./options.ts"
import type { PanelJevSettings } from "./panel-settings.ts"
import { hostJevSettingsStore, JEV_SETTINGS_HEARTBEAT_MS, JEV_SETTINGS_POLL_MS, newJevSettingsId, type JevSettingsLease, type JevSettingsStore } from "./panel-settings-store.ts"

type Cleanup = () => Promise<void> | void

export function panelManagedJevOptions(defaults: JevOptions, settings: PanelJevSettings): JevOptions {
  const { credentials, skillPruning, testCompression, reasoningBudget } = settings
  return {
    ...defaults,
    credentials,
    // Classifier credentials carry their own endpoint and never use the TypeSafe URL or Keychain.
    ...(credentials === "openchamber-classifier" ? { baseURL: DEFAULT_JEV_BASE_URL, keychainService: false as const } : {}),
    enabled: [skillPruning, testCompression, reasoningBudget].some((mode) => mode !== "off"),
    points: {
      safetyPreCheck: { ...defaults.points.safetyPreCheck, mode: "off" },
      skillPruning: { ...defaults.points.skillPruning, mode: skillPruning },
      testCompression: { ...defaults.points.testCompression, mode: testCompression },
      reasoningBudget: { ...defaults.points.reasoningBudget, mode: reasoningBudget },
    },
  }
}

interface PanelRuntimeInput {
  readonly store: Pick<JevSettingsStore, "read" | "publish" | "remove">
  readonly instance: string
  readonly explicit: boolean
  readonly install: (settings: PanelJevSettings) => Promise<Cleanup>
  readonly log: Logger
  readonly now?: () => number
}

export function createPanelRuntime({ store, instance, explicit, install, log, now = Date.now }: PanelRuntimeInput) {
  let stopped = false
  let flight: Promise<void> | undefined
  let teardown: Promise<void> | undefined
  let active: Cleanup | undefined
  let installed: string | null = null
  let failed: string | null = null
  let lastLease: { readonly revision: string | null; readonly time: number } | undefined
  let warned = false

  async function deactivate(): Promise<void> {
    installed = null
    // Keep a failed disposal so later refreshes retry it before installing anything else.
    await active?.()
    active = undefined
  }

  async function publish(revision: string | null): Promise<void> {
    const time = now()
    if (stopped || (lastLease?.revision === revision && time >= lastLease.time && time - lastLease.time < JEV_SETTINGS_HEARTBEAT_MS)) return
    const state: JevSettingsLease = { revision, source: explicit ? "explicit" : "panel" }
    await store.publish(instance, state)
    lastLease = { revision, time }
  }

  async function reconcile(): Promise<void> {
    if (explicit) return publish(null)
    let desired: Awaited<ReturnType<JevSettingsStore["read"]>>
    try {
      desired = await store.read()
    } catch (error) {
      await deactivate()
      throw error
    }
    if (stopped) return
    if (installed !== desired.revision && failed !== desired.revision) {
      await deactivate()
      if (stopped) return
      try {
        active = await install(desired.settings)
      } catch (error) {
        failed = desired.revision
        throw error
      }
      installed = desired.revision
      failed = null
      // Setup can await hooks. A save during setup must not get a stale acknowledgment.
      try {
        if (!stopped && (await store.read()).revision === installed) return publish(installed)
      } catch (error) {
        await deactivate()
        throw error
      }
      await deactivate()
    }
    await publish(installed)
  }

  return {
    refresh(): Promise<void> {
      if (stopped) return Promise.resolve()
      return flight ??= reconcile().then(() => {
        if (failed === null) warned = false
      }, async () => {
        if (!warned) log.warn("OpenChamber Jev settings could not be applied or reported")
        warned = true
        // A prior successful heartbeat must not remain visible after a local failure.
        await publish(null).catch(() => undefined)
      }).finally(() => { flight = undefined })
    },
    dispose(): Promise<void> {
      stopped = true
      return teardown ??= (async () => {
        try {
          await flight
          await deactivate()
        } finally {
          await store.remove(instance).catch(() => undefined)
        }
      })()
    },
  }
}

/** Connects the real Jev hooks to a settings store. The caller owns the polling schedule. */
export async function connectOpenChamberJev(
  ctx: Plugin.Context, defaults: JevOptions, log: Logger, getStore: () => JevSettingsStore, deps: JevDeps = {},
): Promise<{ readonly refresh?: () => Promise<void>; readonly dispose: Cleanup }> {
  // Presence, not validity, selects explicit configuration. Even {} or invalid input must not enable panel options.
  const explicit = Boolean(ctx.options && Object.hasOwn(ctx.options, "jev"))
  let cleanExplicit: Cleanup | undefined
  if (explicit) {
    try { cleanExplicit = await setupJev(ctx, defaults, log, deps) } catch { log.error("Jev setup failed") }
  }
  let store: JevSettingsStore
  try {
    store = getStore()
  } catch {
    return { dispose: cleanExplicit ?? (() => undefined) }
  }
  const runtime = createPanelRuntime({
    store, explicit, instance: newJevSettingsId(), log, now: deps.now,
    install: (settings) => setupJev(ctx, panelManagedJevOptions(defaults, settings), log, { ...deps, strictCleanup: true }),
  })
  return {
    refresh: runtime.refresh,
    dispose: async () => {
      try { await runtime.dispose() } finally { await cleanExplicit?.() }
    },
  }
}

export async function setupOpenChamberJev(ctx: Plugin.Context, defaults: JevOptions, log: Logger): Promise<Cleanup> {
  const { refresh, dispose } = await connectOpenChamberJev(ctx, defaults, log, hostJevSettingsStore)
  if (!refresh) return dispose
  void refresh()
  const timer = setInterval(() => { void refresh() }, JEV_SETTINGS_POLL_MS)
  timer.unref()
  return async () => {
    clearInterval(timer)
    await dispose()
  }
}
