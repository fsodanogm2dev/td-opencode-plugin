import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs/promises"
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createJevSettingsStore, supportedJevSettingsHome } from "../../../src/jev/panel-settings-store.ts"
import { PANEL_JEV_OFF } from "../../../src/jev/panel-settings.ts"

const id = "a".repeat(32)
let home: string
let root: string
let file: string
const env = () => ({ home, uid: process.getuid!() })

beforeEach(async () => {
  home = await mkdtemp(join(await realpath(tmpdir()), "jev-settings-"))
  root = join(home, ".td-opencode-plugin")
  file = join(root, "jev-settings.json")
})
afterEach(() => rm(home, { recursive: true, force: true }))

describe("private Jev settings", () => {
  test("rejects home and XDG mismatches rather than writing to alternate locations", () => {
    expect(supportedJevSettingsHome("/home/me", "/home/me", {})).toBe(true)
    expect(supportedJevSettingsHome("/home/me", "/home/me", { XDG_DATA_HOME: "/home/me/.local/share" })).toBe(true)
    expect(supportedJevSettingsHome("/home/other", "/home/me", {})).toBe(false)
    expect(supportedJevSettingsHome("/home/me", "/home/me", { XDG_DATA_HOME: "/other/data" })).toBe(false)
    expect(supportedJevSettingsHome("/home/me", "/home/me", { XDG_CONFIG_HOME: "relative" })).toBe(false)
  })

  test("missing settings stay off without creating files, and valid writes replace the previous revision", async () => {
    const store = createJevSettingsStore(env())
    expect(await store.read()).toEqual({ revision: "default", settings: PANEL_JEV_OFF })
    expect(await store.leases()).toEqual([])
    expect(await readdir(home)).toEqual([])
    const active = await store.save({ ...PANEL_JEV_OFF, credentials: "openchamber-classifier", skillPruning: "shadow" })
    expect(await store.read()).toEqual(active)
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ version: 1, ...active })
    expect((await lstat(root)).mode & 0o777).toBe(0o700)
    expect((await lstat(file)).mode & 0o777).toBe(0o600)
    const inactive = await store.save(PANEL_JEV_OFF)
    expect(inactive.revision).not.toBe(active.revision)
    expect(await store.read()).toEqual(inactive)
    expect(await readdir(root)).toEqual(["jev-settings.json"])
  })

  test("rejects unexpected credential sources and connection fields in the stored document", async () => {
    const store = createJevSettingsStore(env())
    const snapshot = await store.save(PANEL_JEV_OFF)
    for (const settings of [
      { ...PANEL_JEV_OFF, credentials: "openai" },
      { ...PANEL_JEV_OFF, credentials: "openchamber-classifier", endpoint: "https://fixture.invalid" },
    ]) {
      await writeFile(file, JSON.stringify({ version: 1, revision: snapshot.revision, settings }))
      await expect(store.read()).rejects.toThrow()
    }
  })

  test("rejects symlinked parents and settings, hard links, permissive modes and corrupt settings", async () => {
    const store = createJevSettingsStore(env())
    const trap = join(home, "trap")
    await mkdir(trap, { mode: 0o700 })
    await symlink(trap, root)
    await expect(store.read()).rejects.toThrow()
    await expect(store.save(PANEL_JEV_OFF)).rejects.toThrow()
    expect(await readdir(trap)).toEqual([])
    await unlink(root)
    await mkdir(root, { mode: 0o700 })
    const outside = join(trap, "outside.json")
    await writeFile(outside, "outside", { mode: 0o600 })
    for (const attach of [symlink, link]) {
      await attach(outside, file)
      await expect(store.read()).rejects.toThrow()
      await expect(store.save(PANEL_JEV_OFF)).rejects.toThrow()
      await unlink(file)
    }
    expect(await readFile(outside, "utf8")).toBe("outside")
    await store.save(PANEL_JEV_OFF)
    await chmod(file, 0o644)
    await expect(store.read()).rejects.toThrow()
    await expect(store.save(PANEL_JEV_OFF)).rejects.toThrow()
    await chmod(file, 0o600)
    await writeFile(file, "{ \"version\": 9 }")
    await expect(store.read()).rejects.toThrow()
  })

  test("compares ownership and returns only unexpired, well-formed leases", async () => {
    const store = createJevSettingsStore({ ...env(), uid: process.getuid!() + 1 })
    await expect(store.read()).rejects.toThrow()
    let now = Date.now()
    const good = createJevSettingsStore({ ...env(), now: () => now })
    const lease = { revision: "default", source: "panel" } as const
    await good.publish(id, lease)
    expect(await good.leases()).toEqual([lease])
    expect(await createJevSettingsStore({ ...env(), now: () => now, isAlive: () => false }).leases()).toEqual([])
    now += 20_000
    expect(await good.leases()).toEqual([])
    await good.publish(id, { revision: null, source: "explicit" })
    expect(await good.leases()).toEqual([{ revision: null, source: "explicit" }])
    await good.remove(id)
    expect(await good.leases()).toEqual([])
  })

  test("ignores unrelated runtime entries instead of counting them toward the bounded scan", async () => {
    let now = Date.now()
    const store = createJevSettingsStore({ ...env(), now: () => now })
    await store.publish(id, { revision: "default", source: "panel" })
    const runtime = join(root, "jev-settings-runtime")
    // A busy or foreign runtime directory must not exhaust the entry bound or fail the read.
    for (let i = 0; i < 300; i++) await writeFile(join(runtime, `note-${i}`), "x", { mode: 0o600 })
    expect(await store.leases()).toEqual([{ revision: "default", source: "panel" }])
  })

  test("a failed atomic replacement leaves the previous settings and removes its temporary file", async () => {
    const normal = createJevSettingsStore(env())
    const initial = await normal.save(PANEL_JEV_OFF)
    const failed = createJevSettingsStore({ ...env(), fs: {
      ...fs,
      async rename() { throw new Error("rename failed") },
    } })
    await expect(failed.save({ ...PANEL_JEV_OFF, skillPruning: "enforce" })).rejects.toThrow()
    expect(await normal.read()).toEqual(initial)
    expect(await readdir(root)).toEqual(["jev-settings.json"])
  })
})
