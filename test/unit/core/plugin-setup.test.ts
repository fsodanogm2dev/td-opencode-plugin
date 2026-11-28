import { describe, expect, test } from "bun:test"
import { createPlugin, PLUGIN_ID, type PluginSteps } from "../../../src/index.ts"

const SECRET_TEXT = "typesafe-secret-body-must-not-be-logged"

function rig(failing: ReadonlyArray<"fuelix" | "jev"> = []) {
  const calls: string[] = []
  const step = (name: "fuelix" | "jev") => async () => {
    calls.push(`setup ${name}`)
    if (failing.includes(name)) throw new Error(SECRET_TEXT)
    return async () => void calls.push(`cleanup ${name}`)
  }
  const steps: PluginSteps = {
    setupFuelix: step("fuelix") as unknown as PluginSteps["setupFuelix"],
    setupJev: step("jev") as unknown as PluginSteps["setupJev"],
    statusReport: () => (async () => undefined) as ReturnType<PluginSteps["statusReport"]>,
  }
  return { calls, plugin: createPlugin(steps) }
}

async function run(plugin: ReturnType<typeof createPlugin>) {
  const lines: string[] = []
  const original = console.error
  console.error = (...args: unknown[]) => void lines.push(args.map(String).join(" "))
  try {
    const cleanup = await plugin.setup({ options: {} } as never)
    await (cleanup as unknown as () => Promise<void>)()
  } finally {
    console.error = original
  }
  return lines
}

describe("createPlugin: order and isolation", () => {
  test("keeps the plugin ID", () => {
    expect(PLUGIN_ID).toBe("td-opencode-plugin")
    expect(rig().plugin.id).toBe("td-opencode-plugin")
  })

  test("sets up FueliX, then Jev, and cleans up in reverse", async () => {
    const { calls, plugin } = rig()
    await run(plugin)
    expect(calls).toEqual(["setup fuelix", "setup jev", "cleanup jev", "cleanup fuelix"])
  })

  test("a Jev failure logs a fixed message with no TypeSafe data, and FueliX stays", async () => {
    const { calls, plugin } = rig(["jev"])
    const lines = await run(plugin)
    expect(calls).toEqual(["setup fuelix", "setup jev", "cleanup fuelix"])
    expect(lines.some((line) => line.includes("Jev setup failed"))).toBe(true)
    expect(lines.join("\n")).not.toContain(SECRET_TEXT)
  })

  test("a FueliX failure does not stop Jev", async () => {
    const { calls, plugin } = rig(["fuelix"])
    const lines = await run(plugin)
    expect(calls).toEqual(["setup fuelix", "setup jev", "cleanup jev"])
    expect(lines.some((line) => line.includes("FueliX setup failed"))).toBe(true)
  })
})
