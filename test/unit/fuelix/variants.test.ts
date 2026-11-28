import { describe, expect, test } from "bun:test"
import type { FuelixProviderID } from "../../../src/fuelix/catalog-types.ts"
import { resolveVariants } from "../../../src/fuelix/variants.ts"
import live from "../../fixtures/fuelix/variants-live-2.0.32.json"

describe("resolveVariants", () => {
  for (const item of live.cases) {
    test(`matches OpenCode 2.0.32 for ${item.providerID}/${item.modelID}`, () => {
      const variants = resolveVariants({
        providerID: item.providerID as FuelixProviderID,
        modelID: item.modelID,
        outputLimit: item.outputLimit,
      })
      expect(variants).toEqual(item.variants)
    })
  }

  test("returns no variants when reasoning is false", () => {
    expect(resolveVariants({ providerID: "fuelix", modelID: "gemini-3.5-flash", outputLimit: 65536, reasoning: false })).toEqual([])
  })

  test("reasoning true uses the default effort support", () => {
    const ids = resolveVariants({ providerID: "fuelix", modelID: "gemini-3.5-flash", outputLimit: 65536, reasoning: true }).map((v) => v.id)
    expect(ids).toEqual(["low", "medium", "high"])
  })

  test("fuelix kimi-k3.1 exposes low, high, and max reasoning effort", () => {
    const variants = resolveVariants({ providerID: "fuelix", modelID: "kimi-k3.1", outputLimit: 65536, reasoning: true })
    expect(variants).toEqual([
      { id: "low", settings: { reasoningEffort: "low" } },
      { id: "high", settings: { reasoningEffort: "high" } },
      { id: "max", settings: { reasoningEffort: "max" } },
    ])
    expect(resolveVariants({ providerID: "fuelix", modelID: "kimi-k3.1", outputLimit: 65536 }).map((v) => v.id)).toEqual([
      "low",
      "high",
      "max",
    ])
  })

  test("fuelix kimi-k3.1 keeps no variants when reasoning is false", () => {
    expect(resolveVariants({ providerID: "fuelix", modelID: "kimi-k3.1", outputLimit: 65536, reasoning: false })).toEqual([])
  })

  test("kimi override does not apply to other model IDs or providers", () => {
    const ids = (providerID: FuelixProviderID, modelID: string) =>
      resolveVariants({ providerID, modelID, outputLimit: 65536 }).map((v) => v.id)
    expect(ids("fuelix", "kimi-k3")).toEqual(["low", "medium", "high"])
    expect(ids("fuelix", "kimi-k3.1-preview")).toEqual(["low", "medium", "high"])
    expect(ids("fuelix", "global.moonshotai.kimi-k3.1")).toEqual(["low", "medium", "high"])
    expect(ids("fuelix-openai", "kimi-k3.1")).toEqual(ids("fuelix-openai", "gpt-5"))
    expect(ids("fuelix-anthropic", "kimi-k3.1")).toEqual(ids("fuelix-anthropic", "other-model"))
  })

  test("fuelix grok-4.7 exposes no unsupported reasoning-effort variants", () => {
    expect(resolveVariants({ providerID: "fuelix", modelID: "grok-4.7", outputLimit: 65536 })).toEqual([])
    expect(resolveVariants({ providerID: "fuelix", modelID: "grok-4.7", outputLimit: 65536, reasoning: true })).toEqual([])
    expect(resolveVariants({ providerID: "fuelix", modelID: "grok-4.7", outputLimit: 65536, reasoning: false })).toEqual([])
  })

  test("grok override is exact and leaves Kimi and other routes unchanged", () => {
    const ids = (providerID: FuelixProviderID, modelID: string) =>
      resolveVariants({ providerID, modelID, outputLimit: 65536 }).map((v) => v.id)
    expect(ids("fuelix", "grok-4.7-fast")).toEqual(["low", "medium", "high"])
    expect(ids("fuelix", "grok-4")).toEqual(["low", "medium", "high"])
    expect(ids("fuelix", "kimi-k3.1")).toEqual(["low", "high", "max"])
    expect(ids("fuelix-openai", "grok-4.7")).toEqual(ids("fuelix-openai", "gpt-5"))
    expect(ids("fuelix-anthropic", "grok-4.7")).toEqual(ids("fuelix-anthropic", "other-model"))
  })

  test("manual-thinking Claude models derive budgets from the output limit", () => {
    const variants = resolveVariants({ providerID: "fuelix-anthropic", modelID: "claude-sonnet-4-5", outputLimit: 64000 })
    expect(variants.map((v) => [v.id, v.settings])).toEqual([
      ["high", { thinking: { type: "enabled", budgetTokens: 16000 } }],
      ["max", { thinking: { type: "enabled", budgetTokens: 31999 } }],
    ])
  })
})
