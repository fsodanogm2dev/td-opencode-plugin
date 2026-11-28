/**
 * An explicit but invalid `GUARD_PLUGIN_DIR` must fail the Jev/guard-plugin suite, not skip it.
 * The child run stops before any server starts: with no usable entry, the cross-plugin suites are skipped and only
 * the location check runs.
 */

import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { repoRoot } from "./harness.ts"

const SUITE = join(repoRoot(), "test", "integration", "jev-guard-plugin.test.ts")

async function runSuite(env: Record<string, string>) {
  const child = Bun.spawn([process.execPath, "test", SUITE], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/", ...env },
    cwd: repoRoot(),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  return { code, output: stdout + stderr }
}

describe("GUARD_PLUGIN_DIR validation", () => {
  test("a missing folder fails with a clear message", async () => {
    const missing = join(tmpdir(), "td-no-such-guard-plugin-dir")
    const { code, output } = await runSuite({ GUARD_PLUGIN_DIR: missing })
    expect(code).not.toBe(0)
    expect(output).toContain(`GUARD_PLUGIN_DIR=${missing} has no plugin entry`)
    // The failure is reported as a failed test, not only as skipped ones.
    expect(output).toContain("(fail) guard plugin location")
    expect(output).toMatch(/\b1 fail\b/)
  }, 60_000)

  test("an existing folder without an entry file fails", async () => {
    const empty = mkdtempSync(join(tmpdir(), "td-empty-guard-plugin-"))
    try {
      const { code, output } = await runSuite({ GUARD_PLUGIN_DIR: empty })
      expect(code).not.toBe(0)
      expect(output).toContain("has no plugin entry")
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  }, 60_000)

  test("an empty value fails", async () => {
    const { code, output } = await runSuite({ GUARD_PLUGIN_DIR: "" })
    expect(code).not.toBe(0)
    expect(output).toContain("GUARD_PLUGIN_DIR is set but empty")
  }, 60_000)
})
