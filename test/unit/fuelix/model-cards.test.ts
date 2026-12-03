import { describe, expect, test } from "bun:test"
import {
  candidateModelIDs,
  cleanDisplayName,
  createRemoteModelCardFetcher,
  extractCardsFromModelsDev,
  FUELIX_MODEL_RANCH_URL,
  mergeRanchAndModelsDev,
  MODEL_CARDS_STORAGE_KEY,
  MODELS_DEV_URL,
  parseFuelixModelRanch,
  preferredUpstreamProviders,
  providerAuthorityRank,
  readCachedModelCards,
  sanitizeModelCard,
  upstreamIndexKeys,
  writeCachedModelCards,
  type ModelCard,
} from "../../../src/fuelix/model-cards.ts"

describe("model-cards ID normalization and provider ranking", () => {
  test("candidateModelIDs strips deployment/region suffixes, FueliX Claude aliases, and dates without stripping model tiers", () => {
    expect(candidateModelIDs("claude-haiku-5-5-ca")).toContain("claude-haiku-5-5")
    expect(candidateModelIDs("gpt-6.2-sol-bedrock")).toContain("gpt-6.2-sol")
    expect(candidateModelIDs("gpt-4o-mini-2024-07-18-ptu")).toContain("gpt-4o-mini")
    expect(candidateModelIDs("c-haiku-4-5")).toContain("claude-haiku-4-5")
    expect(candidateModelIDs("cursor-c-sonnet-5")).toContain("claude-sonnet-5")
    // Model-tier suffixes must never be stripped.
    expect(candidateModelIDs("gpt-9-new")).toEqual(["gpt-9-new"])
    expect(candidateModelIDs("gpt-5-mini")).not.toContain("gpt-5")
    expect(candidateModelIDs("gemma-4-saif")).not.toContain("gemma-4")
  })

  test("upstreamIndexKeys indexes exact, vendor-slash, Bedrock global/regional, Vertex @default, and canonical IDs", () => {
    const bedrockGlobal = upstreamIndexKeys("amazon-bedrock", "global.amazon.ergo-1.0", "amazon/ergo-1.0")
    expect(bedrockGlobal.find((k) => k.key === "ergo-1.0")?.tier).toBe(1)

    const bedrockRegional = upstreamIndexKeys("amazon-bedrock", "us.amazon.ergo-1.0")
    expect(bedrockRegional.find((k) => k.key === "ergo-1.0")?.tier).toBe(2)

    const vertexDefault = upstreamIndexKeys("google-vertex", "claude-haiku-5-5@default")
    expect(vertexDefault.find((k) => k.key === "claude-haiku-5-5")?.tier).toBe(1)

    const slash = upstreamIndexKeys("openrouter", "meta/muse-ember-1.0")
    expect(slash.find((k) => k.key === "muse-ember-1.0")?.tier).toBe(1)
  })

  test("cleanDisplayName strips trailing cloud/region tags and preserves meaningful qualifiers", () => {
    expect(cleanDisplayName("Ergo 1.0 (Global)")).toBe("Ergo 1.0")
    expect(cleanDisplayName("Ergo 1.0 (US)")).toBe("Ergo 1.0")
    expect(cleanDisplayName("Ergo 1.0 (AWS Bedrock)")).toBe("Ergo 1.0")
    expect(cleanDisplayName("Claude 3.5 Haiku (2024-10-22)")).toBe("Claude 3.5 Haiku (2024-10-22)")
    expect(cleanDisplayName("Muse Wonder")).toBe("Muse Wonder")
  })

  test("providerAuthorityRank puts preferred makers above cloud hosts, opencode, aggregators, and unknown resellers", () => {
    const preferred = preferredUpstreamProviders("fuelix", "ergo-1.0")
    expect(providerAuthorityRank("amazon-bedrock", preferred)).toBeLessThan(providerAuthorityRank("opencode", preferred))
    expect(providerAuthorityRank("opencode", preferred)).toBeLessThan(providerAuthorityRank("openrouter", preferred))
    expect(providerAuthorityRank("openrouter", preferred)).toBeLessThan(providerAuthorityRank("random-reseller", preferred))
  })
})

describe("extractCardsFromModelsDev", () => {
  const sampleModelsDev = {
    "amazon-bedrock": {
      models: {
        "global.amazon.ergo-1.0": {
          name: "Ergo 1.0 (Global)",
          reasoning: true,
          reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
          tool_call: true,
          temperature: false,
          release_date: "2026-12-01",
          modalities: { input: ["text"], output: ["text"] },
          limit: { context: 1_048_576, output: 131_072 },
          cost: { input: 1, output: 3, cache_read: 0.03, cache_write: 1.25 },
          canonical_model_id: "amazon/ergo-1.0",
        },
      },
    },
    meta: {
      models: {
        "muse-ember-1.0": {
          name: "Muse Ember",
          reasoning: true,
          reasoning_options: [{ type: "effort", values: ["minimal", "low", "medium", "high", "xhigh", "max"] }],
          tool_call: true,
          temperature: true,
          release_date: "2026-11-09",
          modalities: { input: ["text", "image", "video", "pdf", "audio"], output: ["text"] },
          limit: { context: 1_048_576, output: 524_288 },
          cost: {
            input: 0.1,
            output: 0.5,
            cache_read: 0.004,
            tiers: [{ input: 0.3, output: 1.5, cache_read: 0.012, tier: { type: "context", size: 200_000 } }],
          },
          canonical_model_id: "meta/muse-ember-1.0",
        },
      },
    },
    openai: {
      models: {
        "gpt-plain": {
          name: "GPT Plain",
          reasoning: false,
          tool_call: true,
          temperature: true,
          release_date: "2026-06-01",
          modalities: { input: ["text", "image"], output: ["text"] },
          limit: { context: 400_000, output: 64_000 },
          cost: { input: 2, output: 8, cache_read: 0.5 },
        },
      },
    },
    "cheap-reseller": {
      models: {
        "ergo-1.0": {
          name: "Cheap Ergo",
          reasoning: true,
          reasoning_options: [{ type: "effort", values: ["low"] }],
          limit: { context: 500_000, output: 64_000 },
          cost: { input: 0.5, output: 1.5 },
          modalities: { input: ["text"], output: ["text"] },
        },
      },
    },
  }

  test("extracts full model cards with reasoning efforts, tiers, limits, modalities, and cleaned names", () => {
    const cards = extractCardsFromModelsDev(sampleModelsDev, [
      { providerID: "fuelix", modelID: "ergo-1.0" },
      { providerID: "fuelix", modelID: "muse-ember-1.0" },
      { providerID: "fuelix-openai", modelID: "gpt-plain" },
      { providerID: "fuelix", modelID: "non-existent" },
    ])
    expect(Object.keys(cards).sort()).toEqual(["ergo-1.0", "gpt-plain", "muse-ember-1.0"])

    expect(cards["ergo-1.0"]).toEqual({
      name: "Ergo 1.0",
      limit: { context: 1_048_576, output: 131_072 },
      cost: [{ input: 1, output: 3, cache: { read: 0.03, write: 1.25 } }],
      capabilities: { tools: true, input: ["text"], output: ["text"], temperature: false },
      reasoning: true,
      variantSupport: { type: "effort", values: ["low", "medium", "high", "xhigh", "max"] },
      released: Date.parse("2026-12-01"),
    })

    expect(cards["muse-ember-1.0"]?.cost).toEqual([
      { input: 0.1, output: 0.5, cache: { read: 0.004, write: 0 } },
      { tier: { type: "context", size: 200_000 }, input: 0.3, output: 1.5, cache: { read: 0.012, write: 0 } },
    ])
    expect(cards["muse-ember-1.0"]?.variantSupport).toEqual({
      type: "effort",
      values: ["minimal", "low", "medium", "high", "xhigh", "max"],
    })
    expect(cards["gpt-plain"]?.reasoning).toBe(false)
    expect(cards["gpt-plain"]?.variantSupport).toBeUndefined()
  })
})

describe("parseFuelixModelRanch and mergeRanchAndModelsDev", () => {
  const sampleMarkdown = `
# Fuel iX Model Inventory

## Chat & Reasoning Models

### TELUS AI Sovereign (SAIF)

| Model | Alias | Model ID | Capabilities | Marking | Input Cost | Output Cost |
| --- | --- | --- | --- | --- | --- | --- |
| **Gemma 4 SAIF** | \`gemma-4-saif\` | \`gemma-4-31b-it\` (FP8) | Text only | Not attested | Free | Free |
| **Hal 2.0 Preview** | \`hal-2.0-preview\` | \`hal-2.0-preview\` | Text only | Not attested | $2.75/M | $13.75/M |

### Google

| Model | Alias | Hosting | Capabilities | Marking | Input Cost | Output Cost | Long-Context Input | Long-Context Output |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Gemini 4** | \`gemini-4-hydrogen\` | Google Cloud | Vision, Audio, Video, Tools, Reasoning | SynthID | $1.50/M | $7.50/M | - | - |
| ↳ | \`gemini-4-neon\` | Google Cloud | - | - | $3.00/M | $15.00/M | - | - |

### Other

| Model | Alias | Hosting | Capabilities | Marking | Input Cost | Output Cost | Long-Context Input | Long-Context Output |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **muse-ember-1.0** | \`muse-ember-1.0\` | Google Cloud | Vision, Tools, Reasoning | Not attested | $0.10/M | $0.50/M | $0.30/M (>200k) | $1.50/M (>200k) |
| **ergo-1.0** | \`ergo-1.0\` | AWS | Tools, Reasoning | Not attested | $1.00/M | $3.00/M | - | - |

## Prompt Cache Pricing

### Google

| Model | Cache Read | Long-Context Cache Read |
| --- | --- | --- |
| **Gemini 4** | $0.075/M | - |

### Other

| Model | Cache Write | Cache Read | Long-Context Cache Write | Long-Context Cache Read |
| --- | --- | --- | --- | --- |
| **ergo-1.0** | $1.25/M | $0.03/M | - | - |
| **muse-ember-1.0** | - | $0.004/M | - | $0.012/M |
`

  test("parses chat tables, continuation rows, cache pricing, long-context tiers, and SAIF model IDs", () => {
    const map = parseFuelixModelRanch(sampleMarkdown)
    const ember = map.get("muse-ember-1.0")
    expect(ember?.card.cost).toEqual([
      { input: 0.1, output: 0.5, cache: { read: 0.004, write: 0 } },
      { tier: { type: "context", size: 200_000 }, input: 0.3, output: 1.5, cache: { read: 0.012, write: 0 } },
    ])
    const ergo = map.get("ergo-1.0")
    expect(ergo?.card.cost).toEqual([{ input: 1, output: 3, cache: { read: 0.03, write: 1.25 } }])
    expect(ergo?.card.reasoning).toBe(true)

    // Continuation row with a different base price must not inherit the parent row's cache price or alias.
    const neon = map.get("gemini-4-neon")
    expect(neon?.card.cost).toEqual([{ input: 3, output: 15, cache: { read: 0, write: 0 } }])
    expect(neon?.lookupAliases).toEqual([])

    const saif = map.get("gemma-4-saif")
    expect(saif?.textOnly).toBe(true)
    expect(saif?.lookupAliases).toEqual(["gemma-4-31b-it"])
    expect(saif?.card.cost).toEqual([{ input: 0, output: 0, cache: { read: 0, write: 0 } }])

    const hal = map.get("hal-2.0-preview")
    expect(hal?.card.name).toBe("Hal 2.0 Preview")
    expect(hal?.card.cost).toEqual([{ input: 2.75, output: 13.75, cache: { read: 0, write: 0 } }])
    expect(hal?.card.reasoning).toBe(false)
  })

  test("mergeRanchAndModelsDev keeps FueliX text-only SAIF name and modalities while borrowing limits from models.dev", () => {
    const map = parseFuelixModelRanch(sampleMarkdown)
    const merged = mergeRanchAndModelsDev(map.get("gemma-4-saif"), {
      name: "Gemma 4 31B IT",
      limit: { context: 262_144, output: 32_768 },
      cost: [{ input: 0.14, output: 0.4, cache: { read: 0, write: 0 } }],
      capabilities: { tools: true, input: ["text", "image"], output: ["text"], temperature: true },
      reasoning: true,
      variantSupport: { type: "effort", values: ["low", "high"] },
    })
    expect(merged).toEqual({
      name: "Gemma 4 SAIF",
      limit: { context: 262_144, output: 32_768 },
      cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
      capabilities: { tools: true, input: ["text"], output: ["text"], temperature: true },
      reasoning: false,
    })
  })
})

describe("storage cache and remote fetcher", () => {
  test("sanitizeModelCard drops invalid fields and round-trips through storage", async () => {
    expect(sanitizeModelCard("not-an-object")).toBeUndefined()
    expect(sanitizeModelCard({ limit: { context: -1, output: 0 } })).toBeUndefined()

    const store = new Map<string, unknown>()
    const storage = {
      get: async (key: string) => store.get(key) as never,
      set: async (key: string, value: unknown) => void store.set(key, value),
    }
    const cards: Record<string, ModelCard> = {
      "ergo-1.0": {
        name: "Ergo 1.0",
        limit: { context: 1_048_576, output: 131_072 },
        cost: [{ input: 1, output: 3, cache: { read: 0.03, write: 1.25 } }],
        reasoning: true,
        variantSupport: { type: "effort", values: ["low", "medium", "high", "xhigh", "max"] },
      },
    }
    await writeCachedModelCards(storage as never, cards, new Date("2026-12-02T00:00:00.000Z"))
    expect(store.has(MODEL_CARDS_STORAGE_KEY)).toBe(true)
    expect(await readCachedModelCards(storage as never)).toEqual({
      fetchedAt: "2026-12-02T00:00:00.000Z",
      cards,
    })
  })

  test("createRemoteModelCardFetcher sends no Authorization header and respects disableModelsDev", async () => {
    const seen: { url: string; auth: string | null }[] = []
    const fetcher = createRemoteModelCardFetcher({
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers)
        seen.push({ url, auth: headers.get("authorization") })
        if (url === FUELIX_MODEL_RANCH_URL) {
          return new Response(
            "## Chat & Reasoning Models\n| Model | Alias | Capabilities | Input Cost | Output Cost |\n| --- | --- | --- | --- | --- |\n| **Hal 2** | `hal-2` | Text only | $2.00/M | $8.00/M |\n",
          )
        }
        return new Response(JSON.stringify({}), { status: 200 })
      },
    })

    const res = await fetcher({
      targets: [{ providerID: "fuelix", modelID: "hal-2" }],
      timeoutMs: 1000,
      disableModelsDev: true,
    })
    expect(seen).toEqual([{ url: FUELIX_MODEL_RANCH_URL, auth: null }])
    expect(res["hal-2"]?.cost).toEqual([{ input: 2, output: 8, cache: { read: 0, write: 0 } }])

    seen.length = 0
    await fetcher({
      targets: [{ providerID: "fuelix", modelID: "hal-2" }],
      timeoutMs: 1000,
      disableModelsDev: false,
    })
    expect(seen.map((s) => s.url).sort()).toEqual([FUELIX_MODEL_RANCH_URL, MODELS_DEV_URL].sort())
    for (const req of seen) expect(req.auth).toBeNull()
  })
})
