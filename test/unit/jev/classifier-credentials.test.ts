import { afterEach, beforeEach, expect, test } from "bun:test"
import { chmod, link, mkdir, mkdtemp, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createJevCache } from "../../../src/jev/cache.ts"
import { readClassifierKey } from "../../../src/jev/classifier-credentials.ts"
import { createJevClient } from "../../../src/jev/client.ts"
import { createClassifierKeyProvider } from "../../../src/jev/credentials.ts"
import type { Env, JevRequest } from "../../../src/jev/types.ts"
import { createMemoryLogger } from "../../../src/log.ts"

const KEY = "opaque-fake-classifier-key"
const NEXT_KEY = "opaque-fake-rotated-classifier-key"
const URL_A = "https://classifier.example/v1/systemone"
const URL_B = "https://classifier.example/another/v1/systemone"
const FILE_NAME = "classifier-endpoint.json"
const fixture = (url = URL_A, key = KEY) => ({ version: 1, endpoint: { url, key, model: "jev-preview" } })

let root: string
let directory: string
let path: string
beforeEach(async () => {
  root = await mkdtemp(join(await realpath(tmpdir()), "td-jev-classifier-unit-"))
  directory = join(root, "openchamber")
  path = join(directory, FILE_NAME)
  await mkdir(directory, { mode: 0o700 })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const env = () => ({ OPENCHAMBER_DATA_DIR: directory })
const read = (environment: Env = env(), homeDir = root) => readClassifierKey(environment, homeDir)
const write = (value: unknown) => writeFile(path, JSON.stringify(value), { mode: 0o600 })
const resolved = (endpoint = URL_A, key = KEY) => ({ endpoint, key, source: "openchamber-classifier" as const })
const writeDefault = async (home: string, value: unknown, mode = 0o600) => {
  const dir = join(home, ".config", "openchamber")
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await writeFile(join(dir, FILE_NAME), JSON.stringify(value), { mode })
}

test("uses the supplied home only for the default and rejects an empty or invalid override without fallback", async () => {
  await write(fixture())
  expect(await read({ OPENCHAMBER_DATA_DIR: `${directory}/` })).toEqual(resolved())
  const alternateHome = join(root, "alternate-home")
  await writeDefault(alternateHome, fixture())

  const home = join(root, "isolated-home")
  const environment = { HOME: alternateHome, XDG_CONFIG_HOME: root }
  expect(await read(environment, home)).toBeUndefined()
  await writeDefault(home, fixture(URL_B, NEXT_KEY), 0o400)
  expect(await read(environment, home)).toEqual(resolved(URL_B, NEXT_KEY))
  for (const invalid of ["", "relative/dir", `${root}/bad\0path`, `${root}/openchamber/../.config/openchamber`]) {
    expect(await read({ OPENCHAMBER_DATA_DIR: invalid }, home)).toBeUndefined()
  }
  expect(await read({ OPENCHAMBER_DATA_DIR: join(root, "missing") }, home)).toBeUndefined()
})

test("an omitted homeDir honors the process HOME and never consults the login account home", async () => {
  const home = join(root, "isolated-home")
  const accountHome = join(root, "fake-account-home")
  await writeDefault(home, fixture(URL_A))
  await writeDefault(accountHome, fixture(URL_B, NEXT_KEY))
  const reader = new URL("../../../src/jev/classifier-credentials.ts", import.meta.url).href
  const program = `
    import { mock } from "bun:test";
    import * as os from "node:os";
    let accountReads = 0;
    mock.module("node:os", () => ({ ...os, userInfo: () => {
      accountReads++;
      return { homedir: process.env.TEST_ACCOUNT_HOME };
    } }));
    const { readClassifierKey } = await import(${JSON.stringify(reader)});
    if ((await readClassifierKey({}))?.endpoint !== process.env.TEST_EXPECT_ENDPOINT || accountReads !== 0) process.exit(1);
  `
  const run = (env: Record<string, string>) => Bun.spawnSync([process.execPath, "-e", program], {
    cwd: root,
    env: { TMPDIR: root, TEST_ACCOUNT_HOME: accountHome, ...env },
  })
  expect(run({ HOME: home, TEST_EXPECT_ENDPOINT: URL_A }).exitCode).toBe(0)
  // Set HOME at process startup for each case: the runtime may cache it.
  expect(run({ HOME: join(root, "empty-home") }).exitCode).toBe(0)
})

test("rejects exposed or non-regular files, hard links, and writable directories", async () => {
  await write(fixture())
  for (const mode of [0o640, 0o604, 0o700]) {
    await chmod(path, mode)
    expect(await read()).toBeUndefined()
  }
  await chmod(path, 0o600)
  const alias = join(directory, "hard-link")
  await link(path, alias)
  expect(await read()).toBeUndefined()
  await unlink(alias)
  for (const mode of [0o720, 0o702]) {
    await chmod(directory, mode)
    expect(await read()).toBeUndefined()
  }
  await chmod(directory, 0o700)
  await chmod(root, 0o777)
  expect(await read()).toBeUndefined()
  await chmod(root, 0o700)
  expect(await read()).toEqual(resolved())
  await unlink(path)
  await mkdir(path, { mode: 0o700 })
  expect(await read()).toBeUndefined()
})

test("rejects symlinks at the file, directory, and ancestor", async () => {
  const original = join(directory, "original")
  await write(fixture())
  await rename(path, original)
  await symlink(original, path)
  expect(await read()).toBeUndefined()
  await unlink(path)
  await rename(original, path)
  const alias = join(root, "alias")
  await symlink(directory, alias)
  expect(await read({ OPENCHAMBER_DATA_DIR: alias })).toBeUndefined()
  const parentAlias = join(directory, "parent-alias")
  await symlink(root, parentAlias)
  expect(await read({ OPENCHAMBER_DATA_DIR: join(parentAlias, "openchamber") })).toBeUndefined()
})

test("rejects a FIFO with no writer without blocking", async () => {
  expect(Bun.spawnSync(["mkfifo", "-m", "600", path]).exitCode).toBe(0)
  // A blocking open exceeds the test deadline. O_NONBLOCK lets fstat reject the FIFO.
  expect(await read()).toBeUndefined()
}, 1500)

test("accepts at most 16 KiB, including an exact-limit file", async () => {
  const exact = JSON.stringify(fixture()).padEnd(16 * 1024, " ")
  await writeFile(path, exact, { mode: 0o600 })
  expect(await read()).toEqual(resolved())
  await writeFile(path, `${exact} `)
  expect(await read()).toBeUndefined()
})

test("rejects malformed files and keys with spaces, control characters or non-ASCII characters", async () => {
  for (const value of [{ ...fixture(), version: 2 }, { version: 1, endpoint: [] }, { version: 1, endpoint: { url: URL_A, key: KEY } }, ...["", "space key", "line\n", "nul\0", "non-ascii-é"].map((key) => fixture(URL_A, key))]) {
    await write(value)
    expect(await read()).toBeUndefined()
  }
  await writeFile(path, `{"truncated": "${KEY}`)
  const log = createMemoryLogger()
  const provider = createClassifierKeyProvider({ env: env(), homeDir: root, log, ttlMs: 0 })
  expect(await provider.resolve()).toBeUndefined()
  expect(await provider.resolve()).toBeUndefined()
  expect(log.lines).toEqual([
    "[td-opencode-plugin] warn OpenChamber classifier credential not found or invalid; upstream Jev checks are skipped until one is configured",
  ])
})

test("accepts HTTPS and loopback HTTP only; rejects user info, query and fragment even when empty", async () => {
  for (const url of ["http://127.0.0.1:48123/v1/systemone", "http://[::1]:48123/v1/systemone", URL_A]) {
    await write(fixture(url))
    expect(await read()).toEqual(resolved(url))
  }
  for (const url of ["https:classifier.example", "ftp://classifier.example/v1/systemone", "http://classifier.example/v1/systemone", "https://@classifier.example/v1/systemone", "https://user:password@classifier.example/v1/systemone", `${URL_A}?`, `${URL_A}?secret=not-real`, `${URL_A}#`, `${URL_A}#fragment`, `${URL_A}\n`, "https://classifier.example\\other"]) {
    await write(fixture(url))
    expect(await read()).toBeUndefined()
  }
})

const request: JevRequest = { state: "a sample failure", questions: { failed: { type: "noul", instructions: "Did the job fail?" } }, timeoutMs: 2000 }
const reply = (model = "jev-1.14.0") => Response.json({ model, answers: { failed: { type: "noul", noul: 0.8 } } })

test("rotation binds cache and in-flight work to both key and full URL; invalid replacements never reuse an old decision", async () => {
  await write(fixture())
  let now = 0
  const keys = createClassifierKeyProvider({ env: env(), homeDir: root, log: createMemoryLogger(), ttlMs: 5, now: () => now })
  const calls: [string, string | null][] = []
  let signalFirst!: () => void
  let releaseFirst!: () => void
  const firstStarted = new Promise<void>((resolve) => { signalFirst = resolve })
  const waitFirst = new Promise<void>((resolve) => { releaseFirst = resolve })
  const client = createJevClient({
    baseURL: "https://ignored.example",
    model: "jev-latest",
    keys,
    locationScope: root,
    cache: createJevCache(),
    fetch: async (url, init) => {
      calls.push([url, new Headers(init.headers).get("Authorization")])
      if (calls.length === 1) {
        signalFirst()
        await waitFirst
      }
      return reply()
    },
  })
  const rotate = async (value: unknown) => {
    await writeFile(`${path}.next`, JSON.stringify(value), { mode: 0o600 })
    await rename(`${path}.next`, path)
    now += 5
  }
  try {
    const first = client.decide(request)
    await firstStarted
    expect(await keys.resolve()).toEqual(resolved())
    await rotate(fixture(URL_B, KEY))
    expect(await client.decide(request)).toMatchObject({ ok: true, value: { cached: false } })
    releaseFirst()
    expect(await first).toMatchObject({ ok: true, value: { cached: false } })
    expect(await client.decide(request)).toMatchObject({ ok: true, value: { cached: true } })
    await rotate(fixture(URL_B, NEXT_KEY))
    expect(await client.decide(request)).toMatchObject({ ok: true, value: { cached: false } })
    await rotate(fixture("http://not-loopback.example/", NEXT_KEY))
    expect(await client.decide(request)).toEqual({ ok: false, error: { code: "no-key" } })
    expect(calls).toEqual([[URL_A, `Bearer ${KEY}`], [URL_B, `Bearer ${KEY}`], [URL_B, `Bearer ${NEXT_KEY}`]])
  } finally {
    releaseFirst()
    client.dispose()
  }
})

test("the client redacts the active key outside Authorization and drops an upstream echo", async () => {
  await write(fixture())
  const keys = createClassifierKeyProvider({ env: env(), homeDir: root, log: createMemoryLogger() })
  const client = createJevClient({
    model: "jev-latest",
    keys,
    locationScope: root,
    fetch: async (url, init) => {
      expect(url).toBe(URL_A)
      expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${KEY}`)
      expect(String(init.body)).toContain("[REDACTED]")
      expect(String(init.body)).not.toContain(KEY)
      return reply(KEY)
    },
  })
  expect(await client.decide({ ...request, state: `output contains ${KEY}` })).toEqual({ ok: false, error: { code: "invalid-response" } })
})

test("the HTTP client does not follow a classifier redirect", async () => {
  let redirected = 0
  let posted = 0
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname === "/v1/systemone") {
        posted++
        return new Response(null, { status: 307, headers: { Location: "/redirect-target" } })
      }
      redirected++
      return reply()
    },
  })
  try {
    await write(fixture(`http://127.0.0.1:${server.port}/v1/systemone`))
    const keys = createClassifierKeyProvider({ env: env(), homeDir: root, log: createMemoryLogger() })
    const client = createJevClient({ model: "jev-latest", keys, locationScope: root })
    expect(await client.decide(request)).toEqual({ ok: false, error: { code: "network" } })
    expect(posted).toBe(1)
    expect(redirected).toBe(0)
  } finally {
    await server.stop(true)
  }
})
