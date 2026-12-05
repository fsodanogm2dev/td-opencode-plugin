import { afterEach, beforeEach, expect, test } from "bun:test"
import { chmodSync, existsSync, linkSync, mkdirSync, realpathSync, renameSync, symlinkSync, truncateSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createApp } from "../../service/app.ts"
import { createJevSummaryReader, JEV_FILE_LIMIT, type JevSummaryReader } from "../../service/jev-summary.ts"
import { call, makeEnv, START, TOKEN, type Env } from "./support/harness.ts"

let env: Env
let home: string
let root: string
let current: string
let previous: string
const stamp = new Date(START).toISOString()
const empty = { appliedEvents: 0, estimatedSavedTokens: 0 }

beforeEach(() => {
  env = makeEnv()
  // On macOS tmpdir can be under /var, a symlink to /private/var.
  home = join(realpathSync(env.root), "home")
  root = join(home, ".local", "share", "td-opencode-plugin", "jev")
  current = join(root, "telemetry.jsonl")
  previous = `${current}.1`
})
afterEach(() => env.cleanup())

const row = (patch: Record<string, unknown> = {}) => JSON.stringify({
  time: stamp, point: "testCompression", mode: "enforce", applied: true, inputChars: 100, outputChars: 60,
  estimatedSavedTokens: 10, ...patch,
}) + "\n"
const file = (path: string, text: string) => {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  writeFileSync(path, text, { mode: 0o600 })
}
const reader = (xdg?: string) => createJevSummaryReader(home, xdg, env.clock.now)
const app = (jevSummary: JevSummaryReader) => createApp({ root: env.root, token: TOKEN, runtime: env.runtime(), jevSummary })

test("reads only applied changes from enforce-mode test compression and skill pruning across both files", async () => {
  file(previous, row() + row({ point: "skillPruning", mode: "shadow" }) + row({ mode: "off" }))
  file(current,
    row({ point: "skillPruning", session: "do-not-return-this", inputChars: 160, outputChars: 60, estimatedSavedTokens: 25 }) +
    row({ applied: false }) + row({ applied: "true" }) + row({ point: "reasoningBudget" }) + row({ point: "safetyPreCheck" }) +
    row({ outputChars: 99, estimatedSavedTokens: 0 }),
  )
  file(`${current}.2`, row({ point: "skillPruning" }))
  const response = await call(app(reader()), "GET", "/jev-summary")
  expect(response).toEqual({ status: 200, body: { ok: true, data: {
    updatedAt: stamp, incomplete: false, testCompression: { appliedEvents: 2, estimatedSavedTokens: 10 },
    skillPruning: { appliedEvents: 1, estimatedSavedTokens: 25 },
  } } })
})

test("malformed, oversized, inconsistent and incomplete rows never inflate the aggregate", async () => {
  file(current,
    "{bad\n" + "[]\n" + row({ pad: "x".repeat(2048) }) + row({ estimatedSavedTokens: 111 }) +
    row({ estimatedSavedTokens: undefined }) + row({ outputChars: 111 }) + row({ inputChars: Infinity }) +
    row() + row({ point: "skillPruning" }).trimEnd(),
  )
  expect(await reader()()).toEqual({
    updatedAt: stamp, incomplete: true, testCompression: { appliedEvents: 1, estimatedSavedTokens: 10 }, skillPruning: empty,
  })
})

test("missing files do not create storage, and an absent current generation still allows the previous one", async () => {
  const read = reader()
  expect(await read()).toEqual({ updatedAt: stamp, incomplete: false, testCompression: empty, skillPruning: empty })
  expect(existsSync(home)).toBe(false)
  file(previous, row())
  expect((await read()).testCompression.estimatedSavedTokens).toBe(10)
})

test("a rotation replaces the older generation, and a new summary can decrease", async () => {
  const read = reader()
  file(previous, row({ inputChars: 460, estimatedSavedTokens: 100 }))
  file(current, row())
  const first = read()
  expect(read()).toBe(first) // Coalesce concurrent reads in the service.
  expect((await first).testCompression.estimatedSavedTokens).toBe(110)
  renameSync(current, previous)
  file(current, row())
  env.clock.advance(4000)
  expect(await read()).toMatchObject({
    updatedAt: new Date(START + 4000).toISOString(), testCompression: { appliedEvents: 2, estimatedSavedTokens: 20 },
  })
})

test("does not follow an absolute nondefault XDG location or fall back to stale default files", async () => {
  file(current, row())
  const response = await call(app(reader(join(env.root, "custom"))), "GET", "/jev-summary")
  expect(response.status).toBe(422)
  expect(response.body.error.code).toBe("JEV_DATA_LOCATION_UNSUPPORTED")
  expect((await reader("relative-data-home")()).testCompression.estimatedSavedTokens).toBe(10)
  expect((await reader(join(home, ".local", "share"))()).testCompression.estimatedSavedTokens).toBe(10)
})

test.each(["file symlink", "directory symlink", "hard link", "public file", "public Jev directory", "writable parent", "oversized file"])(
  "refuses %s without returning a partial summary or path", async (unsafe) => {
    file(current, row())
    switch (unsafe) {
      case "file symlink": symlinkSync(current, previous); break
      case "directory symlink": renameSync(root, `${root}-real`); symlinkSync(`${root}-real`, root); break
      case "hard link": linkSync(current, previous); break
      case "public file": chmodSync(current, 0o644); break
      case "public Jev directory": chmodSync(root, 0o755); break
      case "writable parent": chmodSync(home, 0o777); break
      case "oversized file": truncateSync(current, JEV_FILE_LIMIT + 1); break
    }
    const response = await call(app(reader()), "GET", "/jev-summary")
    expect(response).toEqual({ status: 503, body: { ok: false, error: {
      code: "JEV_READ_FAILED", message: "The Jev savings could not be read.",
    } } })
  },
)

test("accepts a trailing question mark when the query is empty", async () => {
  file(current, row())
  const service = app(reader())
  const plain = await call(service, "GET", "/jev-summary")
  expect(plain.status).toBe(200)
  expect(await call(service, "GET", "/jev-summary?")).toEqual(plain)
})

test("requires authentication and GET on the fixed path, with no query parameters or body", async () => {
  let reads = 0
  const service = app(() => { reads++; return reader()() })
  expect((await call(service, "GET", "/jev-summary?", undefined, {})).status).toBe(401)
  expect((await call(service, "POST", "/jev-summary?")).status).toBe(405)
  expect((await call(service, "GET", "/jev-summary/other?")).status).toBe(404)
  expect((await call(service, "GET", "/jev-summary?path=/other")).status).toBe(400)
  expect((await call(service, "GET", "/jev-summary?#other")).status).toBe(400)
  expect((await call(service, "GET", "/jev-summary?", { path: "/other" })).status).toBe(400)
  expect((await call(service, "GET", "/jev-summary?", undefined, { authorization: `Bearer ${TOKEN}`, "content-length": "5" })).status).toBe(400)
  expect((await call(service, "GET", "/jev-summary?", undefined, { authorization: `Bearer ${TOKEN}`, "transfer-encoding": "chunked" })).status).toBe(400)
  expect(reads).toBe(0)
})
