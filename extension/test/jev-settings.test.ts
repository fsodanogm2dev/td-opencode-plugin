import { GlobalRegistrator } from "@happy-dom/global-registrator"
import type { GuestRequest, GuestRequestResult } from "@openchamber/sdk"
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test"
import type { PanelJevSettings, PanelJevStatus } from "../../src/jev/panel-settings.ts"
import { mountJevSettings } from "../panel/jev-settings.ts"
import { text, tick } from "./support/harness.ts"

beforeAll(() => GlobalRegistrator.register({ url: "https://panel.test/" }))
afterAll(async () => { await GlobalRegistrator.unregister() })
let mounted: ReturnType<typeof mountJevSettings> | undefined
afterEach(() => { mounted?.dispose(); mounted = undefined })

const saved: PanelJevSettings = {
  credentials: "typesafe", skillPruning: "shadow", testCompression: "off", reasoningBudget: "enforce",
}
const answer = (settings: unknown = saved, status: PanelJevStatus = "unknown", http = 200) => ({
  status: http,
  body: JSON.stringify({ ok: true, data: { settings, status } }),
})
const rejection = (status: number, code: string) => ({
  status,
  body: JSON.stringify({ ok: false, error: { code, message: "response text must not be rendered" } }),
})

function start(handle: (req: GuestRequest) => GuestRequestResult | Promise<GuestRequestResult>) {
  const section = document.createElement("section")
  document.body.replaceChildren(section)
  const calls: GuestRequest[] = []
  mounted = mountJevSettings(section, {
    serviceRequest: async (req) => { calls.push(req); return handle(req) },
  })
  const field = (name: keyof PanelJevSettings) => section.querySelector<HTMLSelectElement>(`select[name=${name}]`)!
  const change = (name: keyof PanelJevSettings, value: string) => {
    field(name).value = value
    field(name).dispatchEvent(new Event("change", { bubbles: true }))
  }
  const form = section.querySelector("form")!
  const submit = () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
  return { section, settings: mounted, calls, field, change, submit,
    save: section.querySelector("button")!, status: section.querySelector('[role="status"]')! }
}

test("loads saved modes and credential source, then writes only the exact settings on submit", async () => {
  const wanted: PanelJevSettings = { ...saved, credentials: "openchamber-classifier", testCompression: "enforce" }
  let finish: ((result: GuestRequestResult) => void) | undefined
  let current = answer()
  const { section, settings, calls, field, change, save, status, submit } = start((req) => req.method === "GET"
    ? current
    : new Promise((resolve) => { finish = resolve }))

  expect(calls).toEqual([])
  expect(field("credentials").value).toBe("")
  expect(save.disabled).toBe(true)
  submit()
  settings.setActive(true)
  await tick()
  expect(calls).toEqual([{ method: "GET", path: "/jev-settings" }])
  for (const [key, value] of Object.entries(saved)) {
    const control = field(key as keyof PanelJevSettings)
    expect(control.value).toBe(value)
    expect(section.querySelector(`label[for=${control.id}]`)).not.toBeNull()
    expect(control.getAttribute("aria-describedby")).toContain(`${control.id}-help`)
  }
  expect(section.querySelectorAll("select")).toHaveLength(4)
  expect(section.querySelector("input")).toBeNull()
  expect(text(section)).toContain("other classifier providers are not reused")
  expect(text(status)).toBe("Local application is unconfirmed.")
  expect(save.disabled).toBe(true)
  change("credentials", "openchamber-classifier")
  change("testCompression", "enforce")
  expect(save.disabled).toBe(false)
  expect(calls).toHaveLength(1)
  save.click()
  expect(calls).toHaveLength(2)
  submit() // A second submit while saving must not send another POST.
  expect(calls).toHaveLength(2)
  expect(calls[1]).toEqual({ method: "POST", path: "/jev-settings", body: expect.any(String) })
  expect(JSON.parse(calls[1]!.body!)).toEqual(wanted)
  expect(text(status)).toBe("Saving Jev settings…")
  expect(save.disabled).toBe(true)
  expect(save.dataset.state).toBe("saving")
  expect(text(save)).toContain("Saving…")
  finish!(answer(wanted, "unknown", 202))
  await tick()
  expect(text(status)).toBe("Saved on this host. Waiting for local OpenCode confirmation.")
  expect(save.dataset.state).toBe("saved")
  expect(text(save)).toContain("Saved")
  await settings.refresh()
  expect(save.dataset.state).toBe("saved") // The confirmation flash survives a background refresh.

  current = answer(wanted, "applied")
  await settings.refresh()
  expect(text(status)).toContain("All reporting OpenCode plugin instances managed by this panel confirmed")
  expect(text(status)).toContain("does not check the current session or classifier")
  expect(save.disabled).toBe(true)

  current = answer(wanted)
  await settings.refresh()
  expect(text(status)).toBe("Local application is unconfirmed.")
  expect(calls.filter((req) => req.method === "POST")).toHaveLength(1)
})

test("the save button sends an enforce draft without relying on form submission", async () => {
  const wanted = { ...saved, skillPruning: "enforce" } as const
  const { settings, calls, change, save, status } = start((req) => req.method === "GET"
    ? answer(saved, "applied")
    : answer(wanted, "unknown", 202))
  settings.setActive(true)
  await tick()
  change("skillPruning", "enforce")
  expect(text(status)).toContain("unsaved changes")
  // A sandboxed iframe without allow-forms blocks the submit event, but not button clicks.
  expect(save.type).toBe("button")
  save.click()
  await tick()
  expect(calls.filter((req) => req.method === "POST")).toHaveLength(1)
  expect(JSON.parse(calls[1]!.body!)).toEqual(wanted)
  expect(text(status)).toBe("Saved on this host. Waiting for local OpenCode confirmation.")
})

test("refresh and tab reentry preserve drafts, merge untouched fields, and block explicit configuration", async () => {
  let current = answer()
  const { settings, calls, field, change, save, status, submit } = start(() => current)
  settings.setActive(true)
  await tick()
  change("skillPruning", "enforce")
  current = answer({ ...saved, testCompression: "shadow" }, "explicit-configuration")
  await settings.refresh()
  expect(field("skillPruning").value).toBe("enforce")
  expect(field("testCompression").value).toBe("shadow")
  expect(field("skillPruning").disabled).toBe(true)
  expect(save.disabled).toBe(true)
  expect(text(status)).toContain("plugin options take precedence")
  submit()
  settings.setActive(false)
  await settings.refresh()
  expect(calls).toHaveLength(2)

  current = answer({ ...saved, credentials: "openchamber-classifier", testCompression: "shadow" })
  settings.setActive(true)
  expect(save.disabled).toBe(true)
  await tick()
  expect(field("credentials").value).toBe("openchamber-classifier")
  expect(field("skillPruning").value).toBe("enforce")
  expect(text(status)).toContain("unsaved changes")
  expect(save.disabled).toBe(false)
  expect(calls.every((req) => req.method === "GET")).toBe(true)
})

test("invalid reads and unexpected response fields cannot enable writes or render service data", async () => {
  let current = answer({ ...saved, credentials: "unsupported" })
  const { settings, section, calls, field, change, save, status, submit } = start(() => current)
  settings.setActive(true)
  await tick()
  expect(field("credentials").value).toBe("")
  expect(save.disabled).toBe(true)
  expect(text(status)).toContain("Could not read")
  current = answer()
  await settings.refresh()
  change("skillPruning", "enforce")
  expect(save.disabled).toBe(false)

  current = answer({ ...saved, endpoint: "https://example.test/private" })
  await settings.refresh()
  expect(save.disabled).toBe(true)
  expect(field("skillPruning").value).toBe("enforce")
  expect(text(status)).toContain("Showing the last read and any unsaved edits.")
  expect(text(section)).not.toContain("https://example.test/private")
  submit()
  expect(calls.every((req) => req.method === "GET")).toBe(true)
})

test("write errors preserve a draft, and a conflict discovered at save blocks further writes", async () => {
  let result = rejection(503, "JEV_SETTINGS_RUNTIME_UNAVAILABLE")
  const { settings, calls, field, change, save, status, submit } = start((req) => req.method === "GET" ? answer() : result)
  settings.setActive(true)
  await tick()
  change("reasoningBudget", "shadow")
  submit()
  await tick()
  expect(field("reasoningBudget").value).toBe("shadow")
  expect(text(status)).toContain("No compatible OpenCode plugin instance has reported")
  expect(text(status)).not.toContain("response text")
  expect(save.disabled).toBe(false)
  result = rejection(409, "JEV_SETTINGS_EXPLICIT_CONFIGURATION")
  submit()
  await tick()
  expect(text(status)).toContain("plugin options take precedence")
  expect(save.disabled).toBe(true)
  submit()
  expect(calls.filter((req) => req.method === "POST")).toHaveLength(2)
})

test("an invalid save receipt is unconfirmed; a reread reconciles it without replaying the write", async () => {
  let current = answer()
  const wanted = { ...saved, skillPruning: "off" }
  const { settings, calls, change, status, submit } = start((req) => req.method === "GET" ? current : answer(wanted, "applied", 202))
  settings.setActive(true)
  await tick()
  change("skillPruning", "off")
  submit()
  await tick()
  expect(text(status)).toContain("Could not confirm the save")
  expect(text(status)).not.toContain("Applied locally")
  current = answer(wanted, "applied")
  await settings.refresh()
  expect(text(status)).toContain("Applied locally")
  expect(calls.filter((req) => req.method === "POST")).toHaveLength(1)
})

test("reentry discards a stale read, and dispose ignores a late save reply", async () => {
  const pending: ((result: GuestRequestResult) => void)[] = []
  const { settings, calls, field, change, save, status, submit } = start(() => new Promise((resolve) => pending.push(resolve)))
  settings.setActive(true)
  settings.setActive(false)
  settings.setActive(true)
  expect(calls).toHaveLength(1)
  pending.shift()!(answer({ ...saved, credentials: "openchamber-classifier" }, "applied"))
  await tick()
  expect(calls).toHaveLength(2)
  expect(field("credentials").value).toBe("")
  pending.shift()!(answer())
  await tick()
  expect(field("credentials").value).toBe("typesafe")
  change("testCompression", "enforce")
  submit()
  settings.dispose()
  const before = text(status)
  pending.shift()!(answer({ ...saved, testCompression: "enforce" }, "unknown", 202))
  await tick()
  expect(text(status)).toBe(before)
  expect(save.disabled).toBe(true)
  expect(calls).toHaveLength(3)
})
