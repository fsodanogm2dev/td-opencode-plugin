import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { PANEL_JEV_OFF, type PanelJevSettings } from "../../../src/jev/panel-settings.ts"
import { JevSettingsLocationError, type JevSettingsLease } from "../../../src/jev/panel-settings-store.ts"
import { createApp } from "../../service/app.ts"
import { createJevSettingsService } from "../../service/jev-settings.ts"
import { TOKEN, call, makeEnv, type Env } from "./support/harness.ts"

let env: Env
beforeEach(() => { env = makeEnv() })
afterEach(() => env.cleanup())

const path = "/jev-settings"
const json = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }
const on: PanelJevSettings = { ...PANEL_JEV_OFF, testCompression: "enforce" }
const custom: PanelJevSettings = { ...on, credentials: "openchamber-classifier" }

function rig() {
  let stored = { revision: "default", settings: PANEL_JEV_OFF }
  let writes = 0
  let leases: JevSettingsLease[] = []
  const store = {
    async read() { return stored },
    async save(settings: PanelJevSettings) { return stored = { settings, revision: String(++writes) } },
    async leases() { return leases },
  }
  const app = createApp({ runtime: env.runtime(), root: env.root, token: TOKEN, jevSettings: createJevSettingsService(() => store) })
  return { app, store, get writes() { return writes }, report(entries: JevSettingsLease[]) { leases = entries } }
}

describe("Jev settings routes", () => {
  test("rejects unauthenticated requests and unexpected request shapes without saving", async () => {
    const { app, store, report } = rig()
    report([{ source: "panel", revision: "default" }])
    expect((await call(app, "GET", path, undefined, {})).status).toBe(401)
    expect((await call(app, "POST", path, on, {})).status).toBe(401)
    expect((await call(app, "GET", `${path}?unexpected=1`)).status).toBe(400)
    expect((await call(app, "GET", path, undefined, { ...json, "content-length": "1" })).status).toBe(400)
    expect((await call(app, "DELETE", path, undefined, json)).status).toBe(405)
    for (const bad of [
      null, [], {}, { ...on, safetyPreCheck: "enforce" }, { ...on, keychainService: false }, { ...on, skillPruning: true },
      { skillPruning: "off", testCompression: "off", reasoningBudget: "off" }, { ...on, credentials: "openchamber" },
      { ...on, credentials: { source: "openchamber-classifier" } }, { ...on, url: "https://fixture.invalid" },
      { ...on, apiKey: "sk-test-not-a-real-key" },
      '{"credentials":"typesafe","credentials":"openchamber-classifier","skillPruning":"off","testCompression":"off","reasoningBudget":"off"}',
    ]) {
      expect((await call(app, "POST", path, bad, json)).status).toBe(400)
    }
    expect((await call(app, "POST", path, ` ${" ".repeat(512)}${JSON.stringify(on)}`, json)).status).toBe(413)
    expect(await store.read()).toEqual({ revision: "default", settings: PANEL_JEV_OFF })
  })

  test("accepts authenticated JSON with or without a content type and rejects an explicit non-JSON type", async () => {
    const state = rig()
    const { app, report } = state
    report([{ source: "panel", revision: "default" }])
    expect((await call(app, "POST", path, on)).status).toBe(202)
    expect((await call(app, "POST", path, custom, json)).status).toBe(202)
    expect((await call(app, "POST", path, on, { ...json, "content-type": "application/json; charset=utf-8" })).status).toBe(202)
    for (const contentType of ["text/plain", "application/x-www-form-urlencoded", ""]) {
      expect((await call(app, "POST", path, custom, { ...json, "content-type": contentType })).status).toBe(400)
    }
    expect(state.writes).toBe(3)
  })

  test("requires a compatible runtime for persistence and matching acknowledgments for application", async () => {
    const state = rig()
    const { app, store, report } = state
    expect((await call(app, "GET", path)).body.data).toEqual({ settings: PANEL_JEV_OFF, status: "unknown" })
    expect((await call(app, "POST", path, on, json)).body.error.code).toBe("JEV_SETTINGS_RUNTIME_UNAVAILABLE")
    expect(state.writes).toBe(0)
    report([{ source: "panel", revision: "default" }])
    const result = await call(app, "POST", path, on, json)
    expect(result.status).toBe(202)
    expect(result.body.data).toEqual({ settings: on, status: "unknown" })
    const { revision } = await store.read()
    report([{ source: "panel", revision }, { source: "panel", revision: "default" }])
    expect((await call(app, "GET", path)).body.data.status).toBe("unknown")
    report([{ source: "panel", revision }])
    expect((await call(app, "GET", path)).body.data).toEqual({ settings: on, status: "applied" })
    const disabled = await call(app, "POST", path, PANEL_JEV_OFF, json)
    expect(disabled.body.data).toEqual({ settings: PANEL_JEV_OFF, status: "unknown" })
    expect((await call(app, "GET", path)).body.data.status).toBe("unknown")
  })

  test("round-trips the saved Custom classifier source without accepting connection details", async () => {
    const { app, report } = rig()
    report([{ source: "panel", revision: "default" }])
    expect((await call(app, "GET", path)).body.data.settings.credentials).toBe("typesafe")
    const result = await call(app, "POST", path, custom, json)
    expect(result.status).toBe(202)
    expect(result.body.data).toEqual({ settings: custom, status: "unknown" })
    expect((await call(app, "GET", path)).body.data.settings).toEqual(custom)
  })

  test("explicit locations take precedence without preventing another managed location from turning off", async () => {
    const state = rig()
    const { app, report } = state
    report([{ source: "explicit", revision: null }])
    expect((await call(app, "GET", path)).body.data).toEqual({ settings: PANEL_JEV_OFF, status: "explicit-configuration" })
    const result = await call(app, "POST", path, custom, json)
    expect(result.status).toBe(409)
    expect(result.body.error.code).toBe("JEV_SETTINGS_EXPLICIT_CONFIGURATION")
    expect(state.writes).toBe(0)
    report([{ source: "panel", revision: "default" }, { source: "explicit", revision: null }])
    expect((await call(app, "GET", path)).body.data.status).toBe("applied")
    expect((await call(app, "POST", path, PANEL_JEV_OFF, json)).status).toBe(202)
  })

  test("reports unsupported location and a failed write as errors", async () => {
    const make = (jevSettings: ReturnType<typeof createJevSettingsService>) =>
      createApp({ runtime: env.runtime(), root: env.root, token: TOKEN, jevSettings })
    const unsupported = make(createJevSettingsService(() => { throw new JevSettingsLocationError() }))
    expect((await call(unsupported, "GET", path)).body.error.code).toBe("JEV_SETTINGS_LOCATION_UNSUPPORTED")
    expect((await call(unsupported, "POST", path, on, json)).status).toBe(422)
    const failed = make(createJevSettingsService(() => ({
      async read() { return { revision: "default", settings: PANEL_JEV_OFF } },
      async leases() { return [{ source: "panel", revision: "default" }] },
      async save() { throw new Error(env.root) },
    })))
    const result = await call(failed, "POST", path, on, json)
    expect(result.status).toBe(503)
    expect(result.body.error.code).toBe("JEV_SETTINGS_WRITE_FAILED")
    expect(JSON.stringify(result.body)).not.toContain(env.root)
  })
})
