import { describe, expect, test } from "bun:test"
import type { FuelixProviderID } from "../../../src/fuelix/catalog-types.ts"
import { extractVariantSupport, resolveVariants } from "../../../src/fuelix/variants.ts"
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

  test("fuelix gemini-4-neon and gemini-4-hydrogen expose low, medium, high, and xhigh reasoning effort", () => {
    for (const modelID of ["gemini-4-neon", "gemini-4-hydrogen"]) {
      const variants = resolveVariants({ providerID: "fuelix", modelID, outputLimit: 65536, reasoning: true })
      expect(variants).toEqual([
        { id: "low", settings: { reasoningEffort: "low" } },
        { id: "medium", settings: { reasoningEffort: "medium" } },
        { id: "high", settings: { reasoningEffort: "high" } },
        { id: "xhigh", settings: { reasoningEffort: "xhigh" } },
      ])
      expect(resolveVariants({ providerID: "fuelix", modelID, outputLimit: 65536 }).map((v) => v.id)).toEqual([
        "low",
        "medium",
        "high",
        "xhigh",
      ])
      expect(resolveVariants({ providerID: "fuelix", modelID, outputLimit: 65536, reasoning: false })).toEqual([])
    }
  })

  test("gemini xhigh override is exact and leaves other Gemini routes and providers unchanged", () => {
    const ids = (providerID: FuelixProviderID, modelID: string) =>
      resolveVariants({ providerID, modelID, outputLimit: 65536 }).map((v) => v.id)
    expect(ids("fuelix", "gemini-4-argon")).toEqual(["low", "medium", "high"])
    expect(ids("fuelix", "gemini-3.8-flash")).toEqual(["low", "medium", "high"])
    expect(ids("fuelix", "gemini-4-neon-preview")).toEqual(["low", "medium", "high"])
    expect(ids("fuelix", "vertex_ai/gemini-4-neon")).toEqual(["low", "medium", "high"])
    expect(ids("fuelix-openai", "gemini-4-neon")).toEqual(ids("fuelix-openai", "gpt-5"))
    expect(ids("fuelix-anthropic", "gemini-4-neon")).toEqual(ids("fuelix-anthropic", "other-model"))
  })

  test("manual-thinking Claude models derive budgets from the output limit", () => {
    const variants = resolveVariants({ providerID: "fuelix-anthropic", modelID: "claude-sonnet-4-5", outputLimit: 64000 })
    expect(variants.map((v) => [v.id, v.settings])).toEqual([
      ["high", { thinking: { type: "enabled", budgetTokens: 16000 } }],
      ["max", { thinking: { type: "enabled", budgetTokens: 31999 } }],
    ])
  })

  test("fuelix muse-wonder-1.0 exposes minimal through xhigh and omits unsupported max", () => {
    expect(
      resolveVariants({
        providerID: "fuelix",
        modelID: "muse-wonder-1.0",
        outputLimit: 131_072,
        reasoning: true,
        support: { type: "effort", values: ["minimal", "low", "medium", "high", "xhigh", "max"] },
      }).map((v) => v.id),
    ).toEqual(["minimal", "low", "medium", "high", "xhigh"])
    expect(resolveVariants({ providerID: "fuelix", modelID: "muse-wonder-1.0", outputLimit: 131_072, reasoning: false })).toEqual([])
  })

  test("explicit effort support translates into each FueliX provider protocol", () => {
    expect(
      resolveVariants({
        providerID: "fuelix",
        modelID: "ergo-1.0",
        outputLimit: 131_072,
        reasoning: true,
        support: { type: "effort", values: ["low", "medium", "high", "xhigh", "max"] },
      }),
    ).toEqual([
      { id: "low", settings: { reasoningEffort: "low" } },
      { id: "medium", settings: { reasoningEffort: "medium" } },
      { id: "high", settings: { reasoningEffort: "high" } },
      { id: "xhigh", settings: { reasoningEffort: "xhigh" } },
      { id: "max", settings: { reasoningEffort: "max" } },
    ])

    expect(
      resolveVariants({
        providerID: "fuelix-openai",
        modelID: "gpt-6.2-sol",
        outputLimit: 128_000,
        reasoning: true,
        support: { type: "effort", values: ["low", "medium", "high", "xhigh", "max"] },
      }).map((v) => v.id),
    ).toEqual(["low", "medium", "high", "xhigh", "max"])

    expect(
      resolveVariants({
        providerID: "fuelix-anthropic",
        modelID: "claude-haiku-5-5",
        outputLimit: 128_000,
        reasoning: true,
        support: { type: "effort", values: ["none", "low", "medium", "high", "xhigh", "max"] },
      }),
    ).toEqual([
      { id: "none", settings: { thinking: { type: "disabled" } } },
      { id: "low", settings: { thinking: { type: "adaptive", display: "summarized" }, effort: "low" } },
      { id: "medium", settings: { thinking: { type: "adaptive", display: "summarized" }, effort: "medium" } },
      { id: "high", settings: { thinking: { type: "adaptive", display: "summarized" }, effort: "high" } },
      { id: "xhigh", settings: { thinking: { type: "adaptive", display: "summarized" }, effort: "xhigh" } },
      { id: "max", settings: { thinking: { type: "adaptive", display: "summarized" }, effort: "max" } },
    ])
  })
})

describe("extractVariantSupport", () => {
  test("returns undefined for absent variants and reasoning false for empty variants", () => {
    expect(extractVariantSupport(undefined)).toBeUndefined()
    expect(extractVariantSupport([])).toEqual({ reasoning: false })
  })

  test("extracts ordered unique effort levels regardless of upstream settings/body dialect", () => {
    expect(
      extractVariantSupport([
        { id: "minimal", settings: { reasoningEffort: "minimal", reasoningSummary: "auto" } },
        { id: "low", body: { additionalModelRequestFields: { reasoningConfig: { maxReasoningEffort: "low" } } } },
        { id: "high", settings: { thinkingConfig: { thinkingLevel: "high" } } },
        { id: "xhigh" },
        { id: "max" },
        { id: "high" },
      ]),
    ).toEqual({ reasoning: true, support: { type: "effort", values: ["minimal", "low", "high", "xhigh", "max"] } })
  })

  test("detects budget-token variants", () => {
    expect(
      extractVariantSupport([
        { id: "high", settings: { thinking: { type: "enabled", budgetTokens: 16000 } } },
        { id: "max", settings: { thinking: { type: "enabled", budgetTokens: 31999 } } },
      ]),
    ).toEqual({ reasoning: true, support: { type: "budget_tokens", min: 1024 } })
  })

  test("treats toggle-only variants (none + thinking) as no selectable effort ladder", () => {
    expect(extractVariantSupport([{ id: "none" }, { id: "thinking" }])).toEqual({ reasoning: false })
    expect(extractVariantSupport([{ id: "none" }])).toEqual({ reasoning: false })
  })
})
