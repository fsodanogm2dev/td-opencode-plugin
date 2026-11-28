/**
 * TD plugin (with Jev) and the independent guard plugin, loaded as two separate plugins on an isolated server.
 *
 * The guards no longer live in this plugin. They ship as their own OpenCode plugin (`openchamber-guard-extension`).
 * The two plugins can load in either order, and Jev must never see a command that a guard denies:
 *
 *   - Guard first: the guard's permission hook runs before Jev's.
 *   - Jev first:   Jev's permission hook would run before the guard's, so the guard has to deny earlier
 *                  (its `tool.execute.before` enforcement), before any permission request exists.
 *
 * Each order runs with Jev safety in `enforce` and in `shadow` mode. Shadow still asks TypeSafe about commands that reach
 * its permission hook, so it proves the same "no leak" rule. A mock TypeSafe on loopback records every request.
 * Fake keys only. The fake `git` and `npm` only append a line to a marker file, so a blocked command is proven not to
 * have run. No real commit, no real TypeSafe request, no paid model.
 *
 * Where the guard plugin comes from:
 *   - `GUARD_PLUGIN_DIR`: an absolute path to a directory that holds the plugin entry (`index.js`, `index.ts`, or
 *     `server.*`), for example `<guard repo>/extension/plugin`.
 *   - otherwise the sibling folder `../openchamber-guard-extension/extension/plugin`.
 * A `GUARD_PLUGIN_DIR` that is set but has no entry file FAILS the run (exit code != 0): a skipped security test would
 * look like a pass. The suite is skipped, with a message that names the paths, only when the variable is unset and the
 * sibling folder has no entry file. The sibling bundle
 * is built from the guard sources (`bun run plugin:build` there). A stale bundle can fail these tests.
 *
 * Run:  bun test test/integration/jev-guard-plugin.test.ts --timeout 180000
 *       GUARD_PLUGIN_DIR=/abs/path/to/plugin bun test test/integration/jev-guard-plugin.test.ts --timeout 180000
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { SAFETY_QUESTION_ID } from "../../src/jev/questions.ts"
import { repoRoot, waitFor } from "./harness.ts"
import {
  FAKE_JEV_KEY,
  createSession,
  drivePrompt,
  startJevStack,
  type JevRecordedRequest,
  type JevStack,
} from "./jev-helpers.ts"

// ---------------------------------------------------------------------------------------------------------------------
// Where is the guard plugin?
// ---------------------------------------------------------------------------------------------------------------------

const ENTRY_NAMES = ["index.js", "index.ts", "index.mjs", "server.js", "server.ts", "server.mjs"]
const SIBLING = join(repoRoot(), "..", "openchamber-guard-extension", "extension", "plugin")
const hasEntry = (dir: string): boolean => ENTRY_NAMES.some((name) => existsSync(join(dir, name)))

/**
 * `dir` is set when a plugin entry was found. `invalid` is set when `GUARD_PLUGIN_DIR` was given and is not usable: that
 * is an error, never a skip, because a skipped security test would look like a pass. Only the absence of both the
 * variable and the sibling package is a skip.
 */
function locateGuardPlugin(): { dir: string | null; invalid: string | null; skipReason: string } {
  const configured = process.env.GUARD_PLUGIN_DIR
  if (configured !== undefined) {
    const trimmed = configured.trim()
    const dir = trimmed === "" ? "" : isAbsolute(trimmed) ? trimmed : resolve(process.cwd(), trimmed)
    if (dir !== "" && hasEntry(dir)) return { dir, invalid: null, skipReason: "" }
    return {
      dir: null,
      invalid:
        dir === ""
          ? "GUARD_PLUGIN_DIR is set but empty. Unset it, or point it at the folder that holds the guard plugin entry."
          : `GUARD_PLUGIN_DIR=${dir} has no plugin entry (${ENTRY_NAMES.join(", ")}). The guard security tests did not run.`,
      skipReason: "",
    }
  }
  return hasEntry(SIBLING)
    ? { dir: SIBLING, invalid: null, skipReason: "" }
    : {
        dir: null,
        invalid: null,
        skipReason: `no guard plugin found: set GUARD_PLUGIN_DIR to the folder that holds its entry file, or build ${SIBLING}`,
      }
}

const guardPlugin = locateGuardPlugin()
if (guardPlugin.dir === null && guardPlugin.invalid === null) console.warn(`[jev-guard-plugin] suite skipped: ${guardPlugin.skipReason}`)

// An explicit but unusable path fails the run. The suites below stay skipped, and this test reports why.
describe("guard plugin location", () => {
  test("GUARD_PLUGIN_DIR, when provided, points at a guard plugin entry", () => {
    if (guardPlugin.invalid !== null) throw new Error(guardPlugin.invalid)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------------------------------

const COMMIT_GUARD = {
  id: "g-commit",
  label: "No commits",
  summary: "Blocks git commit",
  request: "Never commit",
  message: "TD guard test: git commit is blocked for this session.",
  rules: [{ kind: "command", program: "git", subcommands: [["commit"]] }],
  createdAt: "2026-11-12T10:00:00.000Z",
  updatedAt: "2026-11-12T10:00:00.000Z",
}

const isSafetyRequest = (request: JevRecordedRequest): boolean =>
  Object.keys(request.body?.questions ?? {}).includes(SAFETY_QUESTION_ID)

/** TypeSafe rates every command as 0.9 risky. The safety threshold is 0.2. */
const riskyMock = {
  answer: ({ name }: { name: string }): unknown =>
    name === SAFETY_QUESTION_ID ? { type: "noul", noul: 0.9 } : { type: "noul", noul: 0.01 },
}

const shellStep = (command: string) => ({ tool: { name: "shell", args: { command, timeout: 20_000 } } }) as const

type Order = "guard-first" | "jev-first"
type SafetyMode = "enforce" | "shadow"

interface Rig {
  stack: JevStack
  runs(program: string): number
  guard(sessionID: string): void
  stop(): Promise<void>
}

async function startRig(order: Order, mode: SafetyMode, permission: "allow" | "ask"): Promise<Rig> {
  const marker = mkdtempSync(join(tmpdir(), "td-jev-guardplugin-marker-"))
  const binDir = mkdtempSync(join(tmpdir(), "td-jev-guardplugin-bin-"))
  for (const program of ["git", "npm"]) {
    const path = join(binDir, program)
    writeFileSync(path, `#!/bin/sh\nprintf "x\\n" >> "$GUARD_MARKER_DIR/${program}-runs.log"\n`)
    chmodSync(path, 0o755)
  }
  const guardEntry = { package: guardPlugin.dir as string, options: {} }
  const stack = await startJevStack({
    permission: { shell: permission },
    jevMock: riskyMock,
    points: { safetyPreCheck: { mode, failClosed: true, riskThreshold: 0.2 } },
    // The order of the `plugins` array is the registration order: leading plugins first, then TD (FueliX, Jev), then extras.
    ...(order === "guard-first" ? { leadingPlugins: [guardEntry] } : { extraPlugins: [guardEntry] }),
    env: { PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`, GUARD_MARKER_DIR: marker, TD_LIVE: "0" },
  })
  const guardsDir = join(stack.server.dirs.home, ".td-opencode-plugin", "guards")
  let revision = 0
  const rig: Rig = {
    stack,
    runs: (program) => {
      const path = join(marker, `${program}-runs.log`)
      return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).length : 0
    },
    // Writes the store as the extension service does: atomically, with a new revision.
    guard(sessionID) {
      revision++
      mkdirSync(guardsDir, { recursive: true })
      const temporary = join(guardsDir, `.store-${revision}.tmp`)
      const activation = { id: `act-${revision}`, guardId: COMMIT_GUARD.id, sessionId: sessionID, scope: "session", createdAt: new Date().toISOString(), expiresAt: null }
      writeFileSync(temporary, JSON.stringify({ schema: "td-guards/1", revision, guards: [COMMIT_GUARD], activations: [activation] }))
      renameSync(temporary, join(guardsDir, "store.json"))
    },
    async stop() {
      await stack.stop()
      rmSync(marker, { recursive: true, force: true })
      rmSync(binDir, { recursive: true, force: true })
    },
  }
  // Proof that the guard plugin loaded: it writes its runtime report below the isolated HOME.
  await waitFor(
    async () => {
      const dir = join(guardsDir, "runtime")
      const files = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : []
      for (const name of files) {
        try {
          if (JSON.parse(readFileSync(join(dir, name), "utf8")).registered === true) return true
        } catch {
          // The reporter renames a finished file into place. Try again.
        }
      }
      return undefined
    },
    30_000,
    "guard plugin runtime report",
  ).catch((error) => {
    throw new Error(`the guard plugin did not register (${String(error)}). Server log:\n${stack.server.logs().slice(-2000)}`)
  })
  return rig
}

const describeIf = guardPlugin.dir === null ? describe.skip : describe

// ---------------------------------------------------------------------------------------------------------------------
// Shell rule `allow`: both orders, both safety modes
// ---------------------------------------------------------------------------------------------------------------------

for (const order of ["guard-first", "jev-first"] as const) {
  for (const mode of ["enforce", "shadow"] as const) {
    describeIf(`independent guard plugin, ${order}, Jev safety ${mode}, shell rule allow`, () => {
      let rig: Rig
      beforeAll(async () => {
        rig = await startRig(order, mode, "allow")
      }, 180_000)
      afterAll(async () => {
        await rig?.stop()
      })

      test("a guarded git commit is denied with the guard message: no TypeSafe request, no prompt, no run", async () => {
        const sessionID = await createSession(rig.stack)
        rig.guard(sessionID)
        const before = rig.stack.jev.requests.length
        const result = await drivePrompt({
          stack: rig.stack,
          sessionID,
          prompt: "commit",
          steps: [shellStep("git commit -m guarded-sentinel"), { text: "done" }],
        })

        // Final denial, whatever the order.
        expect(rig.runs("git")).toBe(0)
        expect(JSON.stringify(result.messages)).toContain(COMMIT_GUARD.message)
        expect(result.permissions).toEqual([])
        expect(rig.stack.feed.events.filter((event) => event.type === "permission.asked" && event.data?.sessionID === sessionID)).toHaveLength(0)
        // Jev saw nothing: no request at all, and none that carries the command.
        expect(rig.stack.jev.requests.length).toBe(before)
        expect(rig.stack.jev.requests.some((request) => request.stateText.includes("guarded-sentinel") || request.stateText.includes("git commit"))).toBe(false)
        expect(rig.stack.jev.requests.filter(isSafetyRequest)).toEqual([])
        expect(rig.stack.server.logs()).not.toContain("NOT enforced")
      }, 180_000)

      test("an unguarded command still reaches the fake TypeSafe once, with the fake key", async () => {
        const sessionID = await createSession(rig.stack)
        const before = rig.stack.jev.requests.filter(isSafetyRequest).length
        const result = await drivePrompt({
          stack: rig.stack,
          sessionID,
          prompt: "test",
          steps: [shellStep("npm test"), { text: "done" }],
          decide: () => "reject",
        })

        const requests = rig.stack.jev.requests.filter(isSafetyRequest).slice(before)
        expect(requests.length).toBe(1)
        expect(requests[0]!.stateText).toContain("npm test")
        expect(requests[0]!.headers.authorization).toBe(`Bearer ${FAKE_JEV_KEY}`)
        expect(JSON.stringify(result.messages)).not.toContain(COMMIT_GUARD.message)
        if (mode === "enforce") {
          // Jev raises `allow` to `ask`. The test rejects, so the fake npm never ran.
          expect(result.permissions.length).toBe(1)
          expect(result.permissions[0]!.action).toBe("shell")
          expect(result.decisions).toEqual(["reject"])
          expect(rig.runs("npm")).toBe(0)
        } else {
          // Shadow observes only: no prompt, and the allowed command runs.
          expect(result.permissions).toEqual([])
          expect(rig.runs("npm")).toBe(1)
        }
      }, 180_000)

      test("a guarded command in a second turn stays denied after Jev has handled an unguarded one", async () => {
        const sessionID = await createSession(rig.stack)
        rig.guard(sessionID)
        const before = rig.stack.jev.requests.length
        const gitRuns = rig.runs("git")
        const result = await drivePrompt({
          stack: rig.stack,
          sessionID,
          prompt: "commit again",
          steps: [shellStep("git commit -m second-sentinel"), { text: "done" }],
        })
        expect(rig.runs("git")).toBe(gitRuns)
        expect(JSON.stringify(result.messages)).toContain(COMMIT_GUARD.message)
        expect(rig.stack.jev.requests.length).toBe(before)
        expect(rig.stack.jev.requests.some((request) => request.stateText.includes("second-sentinel"))).toBe(false)
      }, 180_000)
    })
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Shell rule `ask`: a guarded command that arrives as `ask` is still denied, in both orders
// ---------------------------------------------------------------------------------------------------------------------

for (const order of ["guard-first", "jev-first"] as const) {
  describeIf(`independent guard plugin, ${order}, Jev safety enforce, shell rule ask`, () => {
    let rig: Rig
    beforeAll(async () => {
      rig = await startRig(order, "enforce", "ask")
    }, 180_000)
    afterAll(async () => {
      await rig?.stop()
    })

    test("a guarded git commit that arrives as ask is denied without a prompt and without a TypeSafe request", async () => {
      const sessionID = await createSession(rig.stack)
      rig.guard(sessionID)
      const result = await drivePrompt({
        stack: rig.stack,
        sessionID,
        prompt: "commit",
        steps: [shellStep("git commit -m guarded-ask-sentinel"), { text: "done" }],
      })

      expect(rig.runs("git")).toBe(0)
      expect(result.permissions).toEqual([])
      expect(rig.stack.feed.events.filter((event) => event.type === "permission.asked" && event.data?.sessionID === sessionID)).toHaveLength(0)
      expect(JSON.stringify(result.messages)).toContain(COMMIT_GUARD.message)
      expect(rig.stack.jev.requests).toEqual([])
    }, 180_000)
  })
}
