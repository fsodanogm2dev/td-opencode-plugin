import { describe, expect, test } from "bun:test"
import type { CatalogEntry } from "../../../src/fuelix/catalog-types.ts"
import { buildModelInfo, buildProviderInfo, enrichFromUpstream, upstreamProviderID } from "../../../src/fuelix/models.ts"
import catalog from "../../fixtures/fuelix/catalog.json"

const entries = catalog.models as unknown as Record<string, CatalogEntry>

describe("buildProviderInfo", () => {
  test("OpenAI Responses provider", () => {
    expect(buildProviderInfo("fuelix-openai", "https://api.fuelix.ai", "auto")).toEqual({
      id: "fuelix-openai",
      integrationID: "fuelix",
      name: "FuelIX (OpenAI Responses)",
      activation: "auto",
      package: "@opencode/ai/providers/openai",
      settings: { baseURL: "https://api.fuelix.ai/v1" },
    } as never)
  })

  test("Anthropic Messages provider", () => {
    const info = buildProviderInfo("fuelix-anthropic", "https://api.fuelix.ai", "enabled")
    expect(info.name).toBe("FuelIX (Anthropic Messages)")
    expect(info.package).toBe("aisdk:@ai-sdk/anthropic")
    expect(info.settings).toEqual({ baseURL: "https://api.fuelix.ai/v1" })
    expect(info.activation).toBe("enabled")
  })

  test("Chat Completions provider", () => {
    const info = buildProviderInfo("fuelix", "https://api.fuelix.ai", "auto")
    expect(info.name).toBe("FuelIX")
    expect(info.package).toBe("@opencode/ai/providers/openai-compatible")
    expect(info.settings).toEqual({ baseURL: "https://api.fuelix.ai", provider: "fuelix" })
  })

  test("carries no secret fields", () => {
    for (const id of ["fuelix-openai", "fuelix-anthropic", "fuelix"] as const) {
      const info = buildProviderInfo(id, "https://api.fuelix.ai", "enabled")
      expect(info.integrationID as string).toBe("fuelix")
      expect(info.headers).toBeUndefined()
      expect(info.body).toBeUndefined()
      const json = JSON.stringify(info)
      for (const word of ["apiKey", "headers", "Authorization", "sk-"]) expect(json).not.toContain(word)
    }
  })
})

describe("buildModelInfo", () => {
  test("converts base cost, tiers, limits, and capabilities", () => {
    const { info, incomplete } = buildModelInfo("fuelix-openai", "gpt-6-luna", entries["gpt-6-luna"])
    expect(incomplete).toEqual([])
    expect(info.name).toBe("GPT-6 Luna")
    expect(info.cost).toEqual([
      { input: 2.5, output: 10, cache: { read: 0.25, write: 0 } },
      { tier: { type: "context", size: 200000 }, input: 5, output: 15, cache: { read: 0.5, write: 0 } },
    ] as never)
    expect(info.limit).toEqual({ context: 400000, output: 128000 })
    expect(info.capabilities).toEqual({ tools: true, input: ["text", "image"], output: ["text"] })
    expect(info.status).toBe("active")
    expect(info.enabled).toBe(true)
    expect(info.time).toEqual({ released: 0 })
    expect(info.variants.map((v) => v.id as string)).toEqual(["none", "minimal", "low", "medium", "high", "xhigh"])
    expect(info.package).toBeUndefined()
    expect(info.settings).toBeUndefined()
  })

  test("reasoning false gives no variants", () => {
    const { info } = buildModelInfo("fuelix", "gemini-3.5-flash", entries["gemini-3.5-flash"])
    expect(info.variants).toEqual([])
  })

  test("unknown model gets defaults and reports incomplete fields", () => {
    const { info, incomplete } = buildModelInfo("fuelix-openai", "gpt-9-new", undefined)
    expect(incomplete).toEqual(["cost", "limit", "capabilities", "variants", "name", "time"])
    expect(info.cost).toEqual([])
    expect(info.limit).toEqual({ context: 200000, output: 32000 })
    expect(info.name).toBe("gpt-9-new")
    expect(info.capabilities).toEqual({ tools: true, input: ["text"], output: ["text"] })
  })

  test("entry without cost reports cost only", () => {
    const { incomplete } = buildModelInfo("fuelix", "text-embedding-4", entries["text-embedding-4"])
    expect(incomplete).toEqual(["cost", "limit"])
  })

  test("keeps the input limit when the catalog sets one", () => {
    const entry: CatalogEntry = { ...entries["claude-opus"]!, limit: { context: 1000, input: 900, output: 100 } }
    expect(buildModelInfo("fuelix-anthropic", "claude-opus", entry).info.limit).toEqual({ context: 1000, input: 900, output: 100 })
  })
})

describe("enrichFromUpstream", () => {
  const upstreamModel = {
    cost: [{ input: 1, output: 2, cache: { read: 0.1, write: 0.2 } }],
    limit: { context: 123000, output: 45000 },
    capabilities: { tools: false, input: ["text", "image"], output: ["text"] },
  }

  function fakeEditor(upstream: Record<string, unknown> | undefined, upstreamProvider = "openai") {
    return {
      get: (id: string) => (id === upstreamProvider && upstream ? { models: new Map(Object.entries(upstream)) } : undefined),
    } as never
  }

  test("copies cost, limit, and capabilities for incomplete models", () => {
    const editor = fakeEditor({ "gpt-9-new": upstreamModel })
    const { info, incomplete } = buildModelInfo("fuelix-openai", "gpt-9-new", undefined)
    expect(enrichFromUpstream(editor, "fuelix-openai", "gpt-9-new", info, incomplete)).toEqual(["cost", "limit", "capabilities"])
    expect(info.cost as unknown).toEqual(upstreamModel.cost)
    expect(info.limit as unknown).toEqual({ context: 123000, output: 45000 })
    expect(info.capabilities as unknown).toEqual({ tools: false, input: ["text", "image"], output: ["text"] })
  })

  test("keeps the package of the model", () => {
    const editor = fakeEditor({ "claude-new-9": upstreamModel }, "anthropic")
    const { info, incomplete } = buildModelInfo("fuelix-anthropic", "claude-new-9", undefined)
    enrichFromUpstream(editor, "fuelix-anthropic", "claude-new-9", info, incomplete)
    expect((info as unknown as { package?: string }).package).toBeUndefined()
  })

  test("does nothing for complete models", () => {
    const editor = fakeEditor({ "gpt-6-luna": upstreamModel })
    const { info, incomplete } = buildModelInfo("fuelix-openai", "gpt-6-luna", entries["gpt-6-luna"])
    const before = structuredClone(info)
    expect(enrichFromUpstream(editor, "fuelix-openai", "gpt-6-luna", info, incomplete)).toEqual([])
    expect(info).toEqual(before)
  })

  test("needs an exact model ID match", () => {
    const editor = fakeEditor({ "gpt-9": upstreamModel })
    const { info, incomplete } = buildModelInfo("fuelix-openai", "gpt-9-new", undefined)
    expect(enrichFromUpstream(editor, "fuelix-openai", "gpt-9-new", info, incomplete)).toEqual([])
  })

  test("maps upstream providers", () => {
    expect(upstreamProviderID("fuelix-anthropic", "x")).toBe("anthropic")
    expect(upstreamProviderID("fuelix-openai", "x")).toBe("openai")
    expect(upstreamProviderID("fuelix", "gemini-4")).toBe("google")
    expect(upstreamProviderID("fuelix", "gemma-3")).toBe("google")
    expect(upstreamProviderID("fuelix", "claude-3")).toBe("anthropic")
    expect(upstreamProviderID("fuelix", "gpt-oss")).toBe("openai")
    expect(upstreamProviderID("fuelix", "mistral-large")).toBe("mistral")
    expect(upstreamProviderID("fuelix", "deepseek-r1")).toBe("deepseek")
    expect(upstreamProviderID("fuelix", "llama-4")).toBe("meta")
    expect(upstreamProviderID("fuelix", "muse-ember-1.0")).toBe("meta")
    expect(upstreamProviderID("fuelix", "ergo-1.0")).toBe("amazon-bedrock")
    expect(upstreamProviderID("fuelix", "grok-4.7")).toBe("xai")
    expect(upstreamProviderID("fuelix", "kimi-k3.1")).toBe("moonshotai")
    expect(upstreamProviderID("fuelix", "qwen3-coder")).toBe("alibaba")
    expect(upstreamProviderID("fuelix", "unknown-brand-1")).toBeUndefined()
  })

  function fakeListEditor(providers: Record<string, Record<string, unknown>>) {
    const records = Object.entries(providers).map(([id, models]) => ({
      provider: { id },
      models: new Map(Object.entries(models).map(([mid, m]) => [mid, { id: mid, modelID: mid, ...(m as Record<string, unknown>) }])),
    }))
    return {
      get: (id: string) => records.find((r) => r.provider.id === id),
      list: () => records,
    } as never
  }

  test("enriches newly pulled models across all upstream providers with variants, name, limits, cost, capabilities, and release time", () => {
    const editor = fakeListEditor({
      "amazon-bedrock": {
        "global.amazon.ergo-1.0": {
          name: "Ergo 1.0 (Global)",
          cost: [{ input: 1, output: 3, cache: { read: 0.03, write: 1.25 } }],
          limit: { context: 1_048_576, output: 131_072 },
          capabilities: { tools: true, input: ["text"], output: ["text"], temperature: false },
          variants: [
            { id: "low", body: { additionalModelRequestFields: { reasoningConfig: { maxReasoningEffort: "low" } } } },
            { id: "medium", body: { additionalModelRequestFields: { reasoningConfig: { maxReasoningEffort: "medium" } } } },
            { id: "high", body: { additionalModelRequestFields: { reasoningConfig: { maxReasoningEffort: "high" } } } },
            { id: "xhigh", body: { additionalModelRequestFields: { reasoningConfig: { maxReasoningEffort: "xhigh" } } } },
            { id: "max", body: { additionalModelRequestFields: { reasoningConfig: { maxReasoningEffort: "max" } } } },
          ],
          time: { released: 1_796_083_200_000 },
        },
      },
      engy: {
        "ergo-1.0": {
          name: "Reseller Ergo",
          cost: [{ input: 0.65, output: 1.95, cache: { read: 0.02, write: 0 } }],
          limit: { context: 1_178_624, output: 131_072 },
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          variants: [{ id: "low" }],
        },
      },
      meta: {
        "muse-ember-1.0": {
          name: "Muse Ember",
          cost: [
            { input: 0.1, output: 0.5, cache: { read: 0.004, write: 0 } },
            { tier: { type: "context", size: 200_000 }, input: 0.3, output: 1.5, cache: { read: 0.012, write: 0 } },
          ],
          limit: { context: 1_048_576, output: 524_288 },
          capabilities: { tools: true, input: ["text", "image", "video", "pdf", "audio"], output: ["text"], temperature: true },
          variants: [
            { id: "minimal", settings: { reasoningEffort: "minimal", reasoningSummary: "auto" } },
            { id: "low", settings: { reasoningEffort: "low", reasoningSummary: "auto" } },
            { id: "medium", settings: { reasoningEffort: "medium", reasoningSummary: "auto" } },
            { id: "high", settings: { reasoningEffort: "high", reasoningSummary: "auto" } },
            { id: "xhigh", settings: { reasoningEffort: "xhigh", reasoningSummary: "auto" } },
            { id: "max", settings: { reasoningEffort: "max", reasoningSummary: "auto" } },
          ],
          time: { released: 1_794_182_400_000 },
        },
      },
    })

    // Ergo 1.0 matches amazon-bedrock/global.amazon.ergo-1.0 over third-party reseller engy, cleans `(Global)`,
    // and translates Bedrock variant IDs into FueliX Chat Completions `{ reasoningEffort }` settings.
    const ergo = buildModelInfo("fuelix", "ergo-1.0", undefined)
    const ergoFilled = enrichFromUpstream(editor, "fuelix", "ergo-1.0", ergo.info, ergo.incomplete)
    expect(ergoFilled).toEqual(["cost", "limit", "capabilities", "variants", "name", "time"])
    expect(ergo.info.name).toBe("Ergo 1.0")
    expect(ergo.info.limit).toEqual({ context: 1_048_576, output: 131_072 })
    expect(ergo.info.cost as unknown).toEqual([{ input: 1, output: 3, cache: { read: 0.03, write: 1.25 } }])
    expect(ergo.info.capabilities).toEqual({ tools: true, input: ["text"], output: ["text"], temperature: false })
    expect(ergo.info.variants as unknown).toEqual([
      { id: "low", settings: { reasoningEffort: "low" } },
      { id: "medium", settings: { reasoningEffort: "medium" } },
      { id: "high", settings: { reasoningEffort: "high" } },
      { id: "xhigh", settings: { reasoningEffort: "xhigh" } },
      { id: "max", settings: { reasoningEffort: "max" } },
    ])
    expect(ergo.info.time).toEqual({ released: 1_796_083_200_000 })

    // Muse Ember matches meta/muse-ember-1.0 with tiered pricing, full modalities, and all 6 effort levels.
    const ember = buildModelInfo("fuelix", "muse-ember-1.0", undefined)
    enrichFromUpstream(editor, "fuelix", "muse-ember-1.0", ember.info, ember.incomplete)
    expect(ember.info.name).toBe("Muse Ember")
    expect(ember.info.limit).toEqual({ context: 1_048_576, output: 524_288 })
    expect(ember.info.cost as unknown).toEqual([
      { input: 0.1, output: 0.5, cache: { read: 0.004, write: 0 } },
      { tier: { type: "context", size: 200_000 }, input: 0.3, output: 1.5, cache: { read: 0.012, write: 0 } },
    ])
    expect(ember.info.capabilities.input as string[]).toEqual(["text", "image", "video", "pdf", "audio"])
    expect(ember.info.variants.map((v) => v.id as string)).toEqual(["minimal", "low", "medium", "high", "xhigh", "max"])
  })

  test("removes default reasoning variants when the upstream model has no variants", () => {
    const editor = fakeListEditor({
      openai: {
        "gpt-9-plain": {
          name: "GPT-9 Plain",
          cost: [{ input: 1, output: 4, cache: { read: 0.25, write: 0 } }],
          limit: { context: 500_000, output: 64_000 },
          capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
          variants: [],
        },
      },
    })
    const { info, incomplete } = buildModelInfo("fuelix-openai", "gpt-9-plain", undefined)
    expect(info.variants.length).toBeGreaterThan(0)
    const filled = enrichFromUpstream(editor, "fuelix-openai", "gpt-9-plain", info, incomplete)
    expect(filled).toContain("variants")
    expect(info.variants).toEqual([])
  })

  test("matches FueliX regional/deployment suffixes and merges missing cost from secondary providers", () => {
    const editor = fakeListEditor({
      anthropic: {
        "claude-haiku-5-5": {
          name: "Claude Haiku 5.5",
          cost: [],
          limit: { context: 1_000_000, output: 128_000 },
          capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"], temperature: false },
          variants: [{ id: "none" }, { id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }, { id: "max" }],
          time: { released: 1_791_331_200_000 },
        },
      },
      "google-vertex": {
        "claude-haiku-5-5@default": {
          name: "Claude Haiku 5.5",
          cost: [{ input: 0.1, output: 0.5, cache: { read: 0.01, write: 0.125 } }],
          limit: { context: 1_000_000, output: 128_000 },
          capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"] },
          variants: [{ id: "low" }, { id: "high" }],
        },
      },
    })
    const { info, incomplete } = buildModelInfo("fuelix-anthropic", "claude-haiku-5-5-ca", undefined)
    enrichFromUpstream(editor, "fuelix-anthropic", "claude-haiku-5-5-ca", info, incomplete)
    expect(info.name).toBe("Claude Haiku 5.5")
    expect(info.limit).toEqual({ context: 1_000_000, output: 128_000 })
    // Cost was missing on anthropic and filled from google-vertex; variants stayed authoritative from anthropic.
    expect(info.cost as unknown).toEqual([{ input: 0.1, output: 0.5, cache: { read: 0.01, write: 0.125 } }])
    expect(info.variants.map((v) => v.id as string)).toEqual(["none", "low", "medium", "high", "xhigh", "max"])
  })

  test("never matches FueliX's own providers during upstream enrichment", () => {
    const editor = fakeListEditor({
      fuelix: {
        "brand-new-model": {
          name: "Self",
          cost: [{ input: 99, output: 99, cache: { read: 0, write: 0 } }],
          limit: { context: 999_999, output: 99_999 },
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          variants: [],
        },
      },
    })
    const { info, incomplete } = buildModelInfo("fuelix", "brand-new-model", undefined)
    expect(enrichFromUpstream(editor, "fuelix", "brand-new-model", info, incomplete)).toEqual([])
  })

  test("applies FueliX gateway variant override even when upstream lists unsupported efforts (muse-wonder-1.0)", () => {
    const editor = fakeListEditor({
      meta: {
        "muse-wonder-1.0": {
          name: "Muse Wonder",
          cost: [{ input: 4, output: 20, cache: { read: 0.2, write: 0 } }],
          limit: { context: 1_048_576, output: 131_072 },
          capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"], temperature: true },
          variants: [{ id: "minimal" }, { id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }, { id: "max" }],
        },
      },
    })
    const { info, incomplete } = buildModelInfo("fuelix", "muse-wonder-1.0", undefined)
    enrichFromUpstream(editor, "fuelix", "muse-wonder-1.0", info, incomplete)
    expect(info.variants.map((v) => v.id as string)).toEqual(["minimal", "low", "medium", "high", "xhigh"])
  })
})

describe("title model family", () => {
  const entry = (extra: Partial<CatalogEntry> = {}) =>
    ({ provider: "fuelix", kind: "chat", name: "Test", limit: { context: 1000, output: 100 }, input: ["text"], output: ["text"], tools: true, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, ...extra }) as CatalogEntry
  const familyOf = (providerID: Parameters<typeof buildModelInfo>[0], modelID: string, extra: Partial<CatalogEntry> = {}) =>
    (buildModelInfo(providerID, modelID, entry(extra)).info as unknown as { family?: string }).family

  test("the three title models get the family that OpenCode uses to pick a title model", () => {
    expect(familyOf("fuelix-openai", "gpt-6-luna")).toBe("gpt-luna")
    expect(familyOf("fuelix-anthropic", "claude-haiku-5-5")).toBe("claude-haiku")
    expect(familyOf("fuelix", "gemini-3.1-flash-lite")).toBe("gemini-flash-lite")
  })

  test("other models get no family, including other luna, haiku, and flash-lite models", () => {
    for (const [providerID, modelID] of [
      ["fuelix-openai", "gpt-6-luna-mini"],
      ["fuelix-openai", "gpt-5-nano"],
      ["fuelix-anthropic", "claude-haiku-4-5"],
      ["fuelix-anthropic", "claude-opus"],
      ["fuelix", "gemini-2.5-flash-lite"],
      ["fuelix", "gemini-3.5-flash"],
    ] as const) {
      expect(familyOf(providerID, modelID)).toBeUndefined()
      expect("family" in buildModelInfo(providerID, modelID, entry()).info).toBe(false)
    }
  })

  test("a title model ID under another provider gets no family", () => {
    expect(familyOf("fuelix", "gpt-6-luna")).toBeUndefined()
    expect(familyOf("fuelix-openai", "claude-haiku-5-5")).toBeUndefined()
  })

  test("a deprecated title model gets no family", () => {
    expect(familyOf("fuelix-anthropic", "claude-haiku-5-5", { status: "deprecated" })).toBeUndefined()
  })

  test("a title model without a catalog entry is active and gets the family", () => {
    const info = buildModelInfo("fuelix-anthropic", "claude-haiku-5-5", undefined).info as unknown as { family?: string }
    expect(info.family).toBe("claude-haiku")
  })
})
