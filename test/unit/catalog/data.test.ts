import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import type { Catalog } from "../../../src/fuelix/catalog-types.ts"
import { loadCatalog } from "../../../src/fuelix/catalog.ts"
import { buildModelInfo, enrichFromUpstream } from "../../../src/fuelix/models.ts"
import { FORBIDDEN_SUBSTRINGS } from "../../../scripts/lib/build.ts"
import { FIXTURES } from "./helpers.ts"

const root = join(import.meta.dir, "../../..")
const text = await Bun.file(join(root, "data/fuelix-models.json")).text()
const catalog = JSON.parse(text) as Catalog
const liveIds = (await Bun.file(join(FIXTURES, "live-ids-2026-11-28.json")).json()) as string[]

/** Chat entries that have no cost or limit in the inventory or the routing seed. */
const KNOWN_GAPS: Readonly<Record<string, string>> = {}

describe("data/fuelix-models.json", () => {
  test("has the catalog envelope", () => {
    expect(catalog.version).toBe(1)
    expect(catalog.sources.length).toBeGreaterThan(0)
    expect(text.endsWith("}\n")).toBe(true)
  })

  test("models are sorted by ID", () => {
    const ids = Object.keys(catalog.models)
    expect(ids).toEqual([...ids].sort())
  })

  test("contains every live ID as a listed entry", () => {
    expect(liveIds.length).toBe(117)
    for (const id of liveIds) {
      expect(catalog.models[id], id).toBeDefined()
      expect(catalog.models[id]?.listed, id).toBe(true)
    }
  })

  test("contains no secret markers", () => {
    for (const word of FORBIDDEN_SUBSTRINGS) expect(text).not.toContain(word)
  })

  test("every chat entry has cost and limit, except known gaps", () => {
    for (const [id, reason] of Object.entries(KNOWN_GAPS)) console.log(`Known gap ${id}: ${reason}`)
    for (const [id, entry] of Object.entries(catalog.models)) {
      if (entry.kind !== "chat" || id in KNOWN_GAPS) continue
      expect(entry.cost, `${id} cost`).toBeDefined()
      expect(entry.limit, `${id} limit`).toBeDefined()
    }
  })

  test("known gaps are still gaps", () => {
    for (const id of Object.keys(KNOWN_GAPS)) {
      const entry = catalog.models[id]
      expect(entry && (!entry.cost || !entry.limit), `${id} is fixed. Remove it from KNOWN_GAPS.`).toBe(true)
    }
  })

  test("prices are non-negative and tiers ascend", () => {
    for (const [id, entry] of Object.entries(catalog.models)) {
      for (const value of Object.values(entry.cost ?? {})) expect(value, id).toBeGreaterThanOrEqual(0)
      const tiers = entry.costTiers ?? []
      expect(tiers.map((tier) => tier.contextOver), id).toEqual(tiers.map((tier) => tier.contextOver).sort((a, b) => a - b))
    }
  })
})

describe("kimi-k3.1", () => {
  // Source: fuelix/LLM-Inventory@c73cb55a1f7c59f430254a1b14e763e0521916f8, deployment bedrock/global.moonshotai.kimi-k3.1.
  const entry = catalog.models["kimi-k3.1"]

  test("is a listed chat entry routed by rule, with no routing seed", () => {
    expect(entry).toBeDefined()
    expect(entry?.provider).toBe("fuelix")
    expect(entry?.kind).toBe("chat")
    expect(entry?.name).toBe("kimi-k3.1")
    expect(entry?.sources).toEqual({ routing: "rule", metadata: "inventory" })
    expect(entry?.listed).toBe(true)
    expect(entry?.status).toBe("active")
  })

  test("survives the runtime loader without dropped fields", async () => {
    const loaded = await loadCatalog(new URL("../../../data/fuelix-models.json", import.meta.url))
    expect(loaded.warning).toBeUndefined()
    expect(loaded.catalog.models["kimi-k3.1"]).toEqual(entry as never)
  })

  test("builds complete model info with exact limits, modalities, tools, and price", () => {
    const { info, incomplete } = buildModelInfo("fuelix", "kimi-k3.1", entry)
    expect(incomplete).toEqual([])
    expect(info.name).toBe("kimi-k3.1")
    expect(info.providerID as string).toBe("fuelix")
    expect(info.status).toBe("active")
    expect(info.limit).toEqual({ context: 1_048_576, output: 131_072 })
    expect(info.capabilities.tools).toBe(true)
    expect(info.capabilities.input as string[]).toEqual(["text", "image"])
    expect(info.capabilities.output as string[]).toEqual(["text"])
    expect(info.cost as unknown).toEqual([{ input: 4, output: 20, cache: { read: 0.2, write: 5 } }])
    expect(info.variants.length).toBeGreaterThan(0)
    expect(info.family).toBeUndefined()
  })

  test("without the entry the runtime falls back to defaults when no upstream exists, and enriches from amazon-bedrock when present", () => {
    const { info, incomplete } = buildModelInfo("fuelix", "kimi-k3.1", undefined)
    expect(incomplete).toEqual(["cost", "limit", "capabilities", "variants", "name", "time"])
    expect(info.limit).toEqual({ context: 200_000, output: 32_000 })
    expect(info.capabilities.input as string[]).toEqual(["text"])
    const emptyEditor = { get: () => undefined, list: () => [] }
    expect(enrichFromUpstream(emptyEditor as never, "fuelix", "kimi-k3.1", info, incomplete)).toEqual([])

    const bedrockRecord = {
      provider: { id: "amazon-bedrock" },
      models: new Map([
        [
          "global.moonshotai.kimi-k3.1",
          {
            id: "global.moonshotai.kimi-k3.1",
            modelID: "global.moonshotai.kimi-k3.1",
            name: "Kimi K3.1 Pro Highspeed (Global)",
            cost: [{ input: 4, output: 20, cache: { read: 0.2, write: 5 } }],
            limit: { context: 1_048_576, output: 131_072 },
            capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
            variants: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "max" }],
            time: { released: 1_792_713_600_000 },
          },
        ],
      ]),
    }
    const richEditor = { get: (id: string) => (id === "amazon-bedrock" ? bedrockRecord : undefined), list: () => [bedrockRecord] }
    const filled = enrichFromUpstream(richEditor as never, "fuelix", "kimi-k3.1", info, incomplete)
    expect(filled).toEqual(["cost", "limit", "capabilities", "variants", "name", "time"])
    expect(info.name).toBe("Kimi K3.1 Pro Highspeed")
    expect(info.limit).toEqual({ context: 1_048_576, output: 131_072 })
    expect(info.cost as unknown).toEqual([{ input: 4, output: 20, cache: { read: 0.2, write: 5 } }])
    // FueliX Bedrock override keeps low, high, max even though upstream listed medium.
    expect(info.variants.map((v) => v.id as string)).toEqual(["low", "high", "max"])
  })
})

describe("grok-4.7", () => {
  // Source: vertex_ai/xai/grok-4.7 in fuelix/LLM-Inventory. The inventory gives no output limit.
  const entry = catalog.models["grok-4.7"]

  test("is a listed chat entry routed by rule, with an output limit that is a manual safety fallback", () => {
    expect(entry?.provider).toBe("fuelix")
    expect(entry?.kind).toBe("chat")
    expect(entry?.name).toBe("grok-4.7")
    expect(entry?.sources).toEqual({ routing: "rule", metadata: "inventory" })
    expect(entry?.listed).toBe(true)
    expect(entry?.status).toBe("active")
    const notes = entry?.notes?.join(" ") ?? ""
    expect(notes).toContain("vertex_ai/xai/grok-4.7")
    expect(notes).toContain("no output limit")
    expect(notes).toContain("not a verified model maximum")
  })

  test("survives the runtime loader without dropped fields", async () => {
    const loaded = await loadCatalog(new URL("../../../data/fuelix-models.json", import.meta.url))
    expect(loaded.warning).toBeUndefined()
    expect(loaded.catalog.models["grok-4.7"]).toEqual(entry as never)
  })

  test("builds complete model info with the 500000 context, the 32000 fallback output, and both price tiers", () => {
    const { info, incomplete } = buildModelInfo("fuelix", "grok-4.7", entry)
    expect(incomplete).toEqual([])
    expect(info.limit).toEqual({ context: 500_000, output: 32_000 })
    expect(info.capabilities.tools).toBe(true)
    expect(info.capabilities.input as string[]).toEqual(["text", "image"])
    expect(info.capabilities.output as string[]).toEqual(["text"])
    expect(info.cost as unknown).toEqual([
      { input: 2, output: 6, cache: { read: 0.5, write: 0 } },
      { tier: { type: "context", size: 200_000 }, input: 4, output: 12, cache: { read: 1, write: 0 } },
    ])
    expect(info.variants).toEqual([])
  })
})
