import type { Plugin } from "@opencode/plugin"
import { expect, test } from "bun:test"
import { realpath } from "node:fs/promises"
import { join } from "node:path"
import { createJevCache } from "../../../src/jev/cache.ts"
import type { JevDeps } from "../../../src/jev/index.ts"
import { connectOpenChamberJev } from "../../../src/jev/panel-runtime.ts"
import { PANEL_JEV_OFF, type PanelJevSettings } from "../../../src/jev/panel-settings.ts"
import { createJevSettingsStore } from "../../../src/jev/panel-settings-store.ts"
import type { ToolAfterEvent } from "../../../src/jev/points/test-output.ts"
import { createMemoryLogger } from "../../../src/log.ts"
import { parseOptions } from "../../../src/options.ts"
import { createApp } from "../../service/app.ts"
import { createJevSettingsService } from "../../service/jev-settings.ts"
import { TOKEN, call, makeEnv } from "./support/harness.ts"

type ToolHook = (event: ToolAfterEvent) => Promise<void>

function hookHost(options: object) {
  const toolHooks = new Set<ToolHook>()
  const noopRegistration = { dispose: async () => undefined }
  const ctx = {
    options,
    location: { directory: "/fixture" },
    integration: {
      transform: async () => noopRegistration,
      connection: { active: async () => undefined, resolve: async () => undefined },
    },
    shell: { hook: async () => noopRegistration },
    tool: { async hook(name: string, callback: ToolHook) {
      expect(name).toBe("execute.after")
      toolHooks.add(callback)
      return { dispose: async () => { toolHooks.delete(callback) } }
    } },
  } as unknown as Plugin.Context
  return { ctx, toolHooks, hook() {
    expect(toolHooks.size).toBe(1)
    return [...toolHooks][0]!
  } }
}

function failedShell(id: string) {
  const text = `AssertionError: fixture ${id}\n${"PASS irrelevant progress output\n".repeat(300)}`
  const original = {
    content: [{ type: "text", text }, { type: "text", text: "Exited with code 1" }],
    output: { exit: 1, output: text },
    metadata: { exit: 1 },
  }
  const event: ToolAfterEvent = { id, sessionID: "fixture", tool: "shell", status: "completed", result: original }
  return { original, event }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((complete) => { resolve = complete })
  return { promise, resolve }
}

const decision = () => new Response(JSON.stringify({
  model: "jev-1.14.0",
  answers: { error_type: { type: "choice", choice: "assertion" }, is_flaky: { type: "noul", noul: 0.01 } },
}))

test("service settings reach real Jev hooks and off cancels an in-flight classification", async () => {
  const env = makeEnv()
  const lateStarted = deferred<AbortSignal>()
  const lateResponse = deferred<Response>()
  const mounts: Array<Awaited<ReturnType<typeof connectOpenChamberJev>>> = []
  try {
    const home = await realpath(env.root)
    const store = createJevSettingsStore({ home, uid: process.getuid!(), now: env.clock.now })
    const app = createApp({ root: home, runtime: env.runtime(), token: TOKEN, jevSettings: createJevSettingsService(() => store) })
    const path = "/jev-settings"
    const post = (settings: PanelJevSettings) => call(app, "POST", path, settings, {
      authorization: `Bearer ${TOKEN}`, "content-type": "application/json",
    })
    const status = () => call(app, "GET", path)
    let requests = 0
    const deps: JevDeps = {
      platform: "linux", homeDir: home, root: join(home, "artifacts"), cleanupLogs: false,
      env: { TYPESAFE_API_KEY: "ts-test-not-a-real-key" }, now: env.clock.now, cache: createJevCache(), fileExists: () => false,
      fetch: async (_input, init) => {
        requests++
        if (!String(init.body).includes("fixture late")) return decision()
        lateStarted.resolve(init.signal!)
        return lateResponse.promise // Ignore abort to prove that a late, valid decision cannot change the result.
      },
    }
    const log = createMemoryLogger()
    const mount = async (host: ReturnType<typeof hookHost>) => {
      const result = await connectOpenChamberJev(host.ctx, parseOptions(host.ctx.options, deps.env).jev, log, () => store, deps)
      mounts.push(result)
      await result.refresh!()
      return result
    }
    const managed = hookHost({})
    const runtime = await mount(managed)
    expect((await status()).body.data).toEqual({ settings: PANEL_JEV_OFF, status: "applied" })
    expect(managed.toolHooks.size).toBe(0)

    const save = async (mode: PanelJevSettings["testCompression"]) => {
      const settings = { ...PANEL_JEV_OFF, testCompression: mode }
      const saved = await post(settings)
      expect(saved.status).toBe(202)
      expect(saved.body.data).toEqual({ settings, status: "unknown" })
      expect((await status()).body.data).toEqual({ settings, status: "unknown" })
      await runtime.refresh!()
      expect((await status()).body.data).toEqual({ settings, status: "applied" })
    }
    await save("shadow")
    const shadow = failedShell("shadow")
    await managed.hook()(shadow.event)
    expect(shadow.event.result).toBe(shadow.original)
    expect(requests).toBe(1)

    const explicit = hookHost({ jev: { enabled: true, telemetry: false, points: {
      safetyPreCheck: { mode: "off" }, testCompression: { mode: "shadow" },
    } } })
    const explicitRuntime = await mount(explicit)
    const explicitHook = explicit.hook()

    await save("enforce")
    const enforceHook = managed.hook()
    const enforced = failedShell("enforced")
    await enforceHook(enforced.event)
    const output = JSON.stringify(enforced.event.result?.content ?? [])
    expect(output).toContain("Jev test-output summary")
    expect(output).toContain("Classification: assertion")
    expect(output.length).toBeLessThan(JSON.stringify(enforced.original.content).length)

    await explicitRuntime.refresh!()
    expect(explicit.hook()).toBe(explicitHook)
    const explicitShadow = failedShell("explicit")
    await explicitHook(explicitShadow.event)
    expect(explicitShadow.event.result).toBe(explicitShadow.original)
    expect(requests).toBe(3)

    const late = failedShell("late")
    const pending = enforceHook(late.event)
    const signal = await lateStarted.promise
    await save("off")
    expect(signal.aborted).toBe(true)
    expect(managed.toolHooks.size).toBe(0)
    lateResponse.resolve(decision())
    await pending
    expect(late.event.result).toBe(late.original)
    const off = failedShell("off")
    await enforceHook(off.event) // A callback captured by the host immediately before disposal is inert too.
    expect(off.event.result).toBe(off.original)
    expect(requests).toBe(4)

    await runtime.dispose()
    expect((await status()).body.data.status).toBe("explicit-configuration")
    expect((await post({ ...PANEL_JEV_OFF, testCompression: "enforce" })).status).toBe(409)
    await explicitRuntime.dispose()
    expect(explicit.toolHooks.size).toBe(0)
    expect((await status()).body.data.status).toBe("unknown")
  } finally {
    lateResponse.resolve(decision())
    try { for (const runtime of mounts.reverse()) await runtime.dispose() } finally { env.cleanup() }
  }
})
