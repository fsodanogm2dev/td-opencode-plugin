import { describe, expect, test } from "bun:test"
import { createMemoryLogger } from "../../../src/log.ts"
import { parseJevOptions } from "../../../src/jev/options.ts"
import { createPanelRuntime, panelManagedJevOptions } from "../../../src/jev/panel-runtime.ts"
import { PANEL_JEV_OFF, type PanelJevSettings } from "../../../src/jev/panel-settings.ts"
import type { JevSettingsLease, JevSettingsSnapshot } from "../../../src/jev/panel-settings-store.ts"

const on: PanelJevSettings = { ...PANEL_JEV_OFF, skillPruning: "enforce" }
const custom: PanelJevSettings = { ...on, credentials: "openchamber-classifier" }

function gate() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => { release = resolve })
  return { promise, release }
}

function fakeStore() {
  let desired: JevSettingsSnapshot = { revision: "default", settings: PANEL_JEV_OFF }
  const leases: JevSettingsLease[] = []
  let removed = 0
  let canRead = true
  let time = 0
  let reads = 0
  return {
    leases,
    get reads() { return reads },
    get removed() { return removed },
    now: () => time,
    tick(ms: number) { time += ms },
    set(revision: string, settings: PanelJevSettings) { desired = { revision, settings } },
    fail() { canRead = false },
    async read() {
      reads++
      if (!canRead) throw new Error("unavailable")
      return desired
    },
    async publish(_id: string, lease: JevSettingsLease) { leases.push(lease) },
    async remove() { removed++ },
  }
}

describe("panel-managed Jev", () => {
  test("defaults off and never uses the safety point", () => {
    const defaults = parseJevOptions(undefined, {}, [])
    expect(panelManagedJevOptions(defaults, PANEL_JEV_OFF).enabled).toBe(false)
    const opts = panelManagedJevOptions(defaults, on)
    expect(opts.credentials).toBe("typesafe")
    expect(opts.enabled).toBe(true)
    expect(opts.points.safetyPreCheck.mode).toBe("off")
    expect(opts.points.testCompression.mode).toBe("off")
    expect(opts.points.reasoningBudget.mode).toBe("off")
    expect(opts.points.skillPruning.mode).toBe("enforce")
  })

  test("selects the saved Custom classifier without using TypeSafe settings or enabling any point", () => {
    const defaults = parseJevOptions(undefined, { TYPESAFE_BASE_URL: "https://typesafe-fixture.invalid" }, [])
    const options = panelManagedJevOptions(defaults, { ...PANEL_JEV_OFF, credentials: "openchamber-classifier" })
    expect(options.enabled).toBe(false)
    expect(options.credentials).toBe("openchamber-classifier")
    expect(options.keychainService).toBe(false)
    expect(options.baseURL).not.toBe(defaults.baseURL)
    expect(Object.values(options.points).map((point) => point.mode)).toEqual(["off", "off", "off", "off"])
    expect(panelManagedJevOptions(defaults, on).baseURL).toBe(defaults.baseURL)
  })

  test("explicit configuration never reads or installs panel settings", async () => {
    const store = fakeStore()
    store.set("custom", custom)
    const runtime = createPanelRuntime({
      instance: "instance", store, explicit: true, log: createMemoryLogger(), now: store.now,
      async install() { throw new Error("should not run") },
    })
    await runtime.refresh()
    await runtime.refresh()
    expect(store.reads).toBe(0)
    expect(store.leases).toEqual([{ source: "explicit", revision: null }])
    store.tick(5_000)
    await runtime.refresh()
    expect(store.leases.length).toBe(2)
    await runtime.dispose()
    await runtime.refresh()
    expect(store.removed).toBe(1)
    expect(store.leases.length).toBe(2)
  })

  test("serializes refresh and waits for the old cleanup before acknowledging off", async () => {
    const store = fakeStore()
    store.set("on", on)
    const aborted = gate()
    const drained = gate()
    const installed: PanelJevSettings[] = []
    const runtime = createPanelRuntime({
      instance: "instance", store, explicit: false, log: createMemoryLogger(), now: store.now,
      async install(settings) {
        installed.push(settings)
        return async () => {
          if (settings.skillPruning !== "off") {
            aborted.release()
            await drained.promise
          }
        }
      },
    })
    await runtime.refresh()
    store.set("off", PANEL_JEV_OFF)
    const transition = runtime.refresh()
    expect(runtime.refresh()).toBe(transition)
    await aborted.promise
    expect(store.leases).toEqual([{ source: "panel", revision: "on" }])
    expect(installed).toEqual([on])
    drained.release()
    await transition
    expect(installed).toEqual([on, PANEL_JEV_OFF])
    expect(store.leases.at(-1)).toEqual({ source: "panel", revision: "off" })
    await runtime.dispose()
    expect(store.removed).toBe(1)
  })

  test("disposes the previous credential source before switching, with the same active modes", async () => {
    const store = fakeStore()
    store.set("on", on)
    const calls: string[] = []
    const runtime = createPanelRuntime({
      instance: "instance", store, explicit: false, log: createMemoryLogger(),
      async install(settings) {
        calls.push(`install ${settings.credentials}`)
        return () => { calls.push(`dispose ${settings.credentials}`) }
      },
    })
    await runtime.refresh()
    store.set("custom", custom)
    await runtime.refresh()
    expect(calls).toEqual(["install typesafe", "dispose typesafe", "install openchamber-classifier"])
    expect(store.leases.at(-1)).toEqual({ source: "panel", revision: "custom" })
    await runtime.dispose()
  })

  test("leaves Jev off on read failure and revokes the reported revision", async () => {
    const store = fakeStore()
    store.set("on", on)
    let cleaned = 0
    const runtime = createPanelRuntime({
      instance: "instance", store, explicit: false, log: createMemoryLogger(),
      async install() { return () => { cleaned++ } },
    })
    await runtime.refresh()
    store.fail()
    await runtime.refresh()
    expect(cleaned).toBe(1)
    expect(store.leases.at(-1)).toEqual({ source: "panel", revision: null })
    await runtime.dispose()
  })

  test("does not acknowledge off if an old registration fails to dispose", async () => {
    const store = fakeStore()
    store.set("on", on)
    let attempts = 0
    const runtime = createPanelRuntime({
      instance: "instance", store, explicit: false, log: createMemoryLogger(),
      async install(settings) {
        return () => {
          if (settings.skillPruning !== "off" && ++attempts === 1) throw new Error("disposal failed")
        }
      },
    })
    await runtime.refresh()
    store.set("off", PANEL_JEV_OFF)
    await runtime.refresh()
    expect(store.leases.at(-1)).toEqual({ source: "panel", revision: null })
    await runtime.refresh()
    expect(attempts).toBe(2)
    expect(store.leases.at(-1)).toEqual({ source: "panel", revision: "off" })
    await runtime.dispose()
  })

  test("never acknowledges a revision superseded while registration was pending", async () => {
    const store = fakeStore()
    store.set("on", on)
    const entered = gate()
    const pending = gate()
    let cleaned = 0
    const runtime = createPanelRuntime({
      instance: "instance", store, explicit: false, log: createMemoryLogger(),
      async install(settings) {
        if (settings.skillPruning === "enforce") {
          entered.release()
          await pending.promise
        }
        return () => { cleaned++ }
      },
    })
    const first = runtime.refresh()
    await entered.promise
    store.set("off", PANEL_JEV_OFF)
    pending.release()
    await first
    expect(cleaned).toBe(1)
    expect(store.leases).toEqual([{ source: "panel", revision: null }])
    await runtime.refresh()
    expect(store.leases.at(-1)).toEqual({ source: "panel", revision: "off" })
    await runtime.dispose()
    expect(cleaned).toBe(2)
  })

  test("unload waits for pending installation, never reports it, and removes the lease", async () => {
    const store = fakeStore()
    const entered = gate()
    const pending = gate()
    let cleaned = 0
    const runtime = createPanelRuntime({
      instance: "instance", store, explicit: false, log: createMemoryLogger(),
      async install() {
        entered.release()
        await pending.promise
        return () => { cleaned++ }
      },
    })
    const refresh = runtime.refresh()
    await entered.promise
    const done = runtime.dispose()
    expect(runtime.dispose()).toBe(done)
    pending.release()
    await Promise.all([refresh, done])
    expect(cleaned).toBe(1)
    expect(store.removed).toBe(1)
    expect(store.leases).toEqual([])
  })
})
