import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { FUELIX_PACKAGES } from "../../src/fuelix/variants.ts"
import type { Catalog } from "../../src/fuelix/catalog-types.ts"
import {
  FAKE_KEY,
  FUELIX_PROVIDERS,
  type ApiModel,
  type ApiProvider,
  entryFor,
  isFuelix,
  listModels,
  listProviders,
  listedChatIDs,
  loadCatalog,
  startFuelixServer,
  startMockFuelix,
  waitForFuelixModels,
  type MockFuelix,
} from "./fuelix-helpers.ts"
import { type IsolatedServer, pluginEntry, startIsolatedServer, waitFor } from "./harness.ts"

const TIMEOUT = 120_000
const NEW_ID = "gpt-7-preview-test"
const REMOVED_ID = "gpt-4o-mini"
/** Live FueliX models absent from `data/fuelix-models.json` that must receive full upstream model cards at runtime. */
const ENRICHED_NEW_IDS = ["ergo-1.0", "muse-ember-1.0", "muse-wonder-1.0"] as const

describe("FueliX plugin in an isolated OpenCode server", () => {
  const catalog: Catalog = loadCatalog()
  const mockList = [...listedChatIDs(catalog).filter((id) => id !== REMOVED_ID), NEW_ID, ...ENRICHED_NEW_IDS].sort()
  let mock: MockFuelix
  let server: IsolatedServer
  let models: ApiModel[]
  let providers: ApiProvider[]
  let providersText: string
  let modelsText: string

  beforeAll(async () => {
    mock = startMockFuelix({ models: mockList })
    server = await startFuelixServer({ baseURL: mock.url, key: FAKE_KEY })
    // Discovery runs after setup and reloads the providers when the ID list differs from the catalog list.
    models = await waitForFuelixModels(server, mockList)
    const listed = await listProviders(server)
    providers = listed.providers.filter((p) => isFuelix(p.id))
    providersText = JSON.stringify(providers)
    modelsText = JSON.stringify(models)
    expect(modelsText.length).toBeGreaterThan(0)
  }, TIMEOUT)

  afterAll(async () => {
    await server?.stop()
    mock?.stop()
  })

  test("registers the three providers", () => {
    expect(providers.map((p) => p.id).sort()).toEqual([...FUELIX_PROVIDERS].sort())
    for (const provider of providers) {
      const id = provider.id as (typeof FUELIX_PROVIDERS)[number]
      expect(provider.integrationID).toBe("fuelix")
      expect(provider.activation).toBe("enabled")
      expect(provider.package).toBe(FUELIX_PACKAGES[id])
      const expectedBase = id === "fuelix" ? mock.url : `${mock.url}/v1`
      expect(provider.settings?.baseURL).toBe(expectedBase)
    }
  })

  test("model IDs equal the discovered list", () => {
    expect([...new Set(models.map((m) => m.id))].sort()).toEqual(mockList)
    expect(models.some((m) => m.id === REMOVED_ID)).toBe(false)
  })

  test("a model that the catalog does not know is routed by rule with default limits", () => {
    const found = models.filter((m) => m.id === NEW_ID)
    expect(found.map((m) => m.providerID)).toEqual(["fuelix-openai"])
    expect(found[0]!.limit).toEqual({ context: 200_000, output: 32_000 })
  })

  test("newly pulled models absent from the catalog receive full upstream model card data", () => {
    for (const id of ENRICHED_NEW_IDS) expect(entryFor(catalog, id)).toBeUndefined()

    const ergo = models.find((m) => m.id === "ergo-1.0") as
      | (ApiModel & { capabilities?: { tools: boolean; input: string[]; output: string[]; temperature?: boolean }; time?: { released: number } })
      | undefined
    expect(ergo?.providerID).toBe("fuelix")
    expect(ergo?.name).toBe("Ergo 1.0")
    expect(ergo?.limit).toEqual({ context: 1_048_576, output: 131_072 })
    expect(ergo?.cost.length).toBeGreaterThan(0)
    expect(ergo?.cost[0]).toMatchObject({ input: 1, output: 3 })
    expect(ergo?.capabilities?.tools).toBe(true)
    expect(ergo?.variants).toEqual([
      { id: "low", settings: { reasoningEffort: "low" } },
      { id: "medium", settings: { reasoningEffort: "medium" } },
      { id: "high", settings: { reasoningEffort: "high" } },
      { id: "xhigh", settings: { reasoningEffort: "xhigh" } },
      { id: "max", settings: { reasoningEffort: "max" } },
    ])
    expect(ergo?.time?.released).toBeGreaterThan(0)

    const ember = models.find((m) => m.id === "muse-ember-1.0") as
      | (ApiModel & { capabilities?: { tools: boolean; input: string[]; output: string[] }; time?: { released: number } })
      | undefined
    expect(ember?.providerID).toBe("fuelix")
    expect(ember?.name).toBe("Muse Ember")
    expect(ember?.limit.context).toBe(1_048_576)
    expect(ember?.limit.output).toBeGreaterThanOrEqual(128_000)
    expect(ember?.cost.length).toBeGreaterThanOrEqual(2)
    expect(ember?.cost[0]).toMatchObject({ input: 0.1, output: 0.5 })
    expect(ember?.capabilities?.input).toContain("image")
    expect(ember?.capabilities?.input).toContain("pdf")
    expect(ember?.variants.map((v) => v.id)).toEqual(["minimal", "low", "medium", "high", "xhigh", "max"])
    expect(ember?.time?.released).toBeGreaterThan(0)

    const wonder = models.find((m) => m.id === "muse-wonder-1.0") as
      | (ApiModel & { capabilities?: { tools: boolean; input: string[]; output: string[] }; time?: { released: number } })
      | undefined
    expect(wonder?.providerID).toBe("fuelix")
    expect(wonder?.name).toBe("Muse Wonder")
    expect(wonder?.limit).toEqual({ context: 1_048_576, output: 131_072 })
    expect(wonder?.cost[0]).toMatchObject({ input: 4, output: 20 })
    expect(wonder?.capabilities?.input).toContain("image")
    expect(wonder?.capabilities?.input).toContain("pdf")
    // FueliX Vertex AI cap omits `max` (rejected with HTTP 400 on FueliX).
    expect(wonder?.variants.map((v) => v.id)).toEqual(["minimal", "low", "medium", "high", "xhigh"])
    expect(wonder?.time?.released).toBeGreaterThan(0)
  })

  test("catalog-backed models carry catalog cost and limits", () => {
    const problems: string[] = []
    let checked = 0
    for (const model of models) {
      const entry = entryFor(catalog, model.id)
      if (!entry) continue
      if (model.providerID !== entry.provider) problems.push(`${model.id}: provider ${model.providerID} != ${entry.provider}`)
      if (!entry.cost) continue // Incomplete entries (no catalog price) are not checked here.
      checked++
      if (model.cost.length === 0) {
        problems.push(`${model.id}: empty cost`)
        continue
      }
      const base = model.cost.find((c) => c.tier === undefined)
      if (
        !base ||
        base.input !== entry.cost.input ||
        base.output !== entry.cost.output ||
        base.cache.read !== entry.cost.cacheRead ||
        base.cache.write !== entry.cost.cacheWrite
      ) {
        problems.push(`${model.id}: base cost ${JSON.stringify(base)} != ${JSON.stringify(entry.cost)}`)
      }
      for (const tier of entry.costTiers ?? []) {
        const actual = model.cost.find((c) => c.tier?.size === tier.contextOver)
        if (!actual || actual.input !== tier.input || actual.output !== tier.output) {
          problems.push(`${model.id}: tier ${tier.contextOver} ${JSON.stringify(actual)} != ${JSON.stringify(tier)}`)
        }
      }
      if (entry.limit) {
        const same =
          model.limit.context === entry.limit.context &&
          model.limit.output === entry.limit.output &&
          model.limit.input === entry.limit.input
        if (!same) problems.push(`${model.id}: limit ${JSON.stringify(model.limit)} != ${JSON.stringify(entry.limit)}`)
      }
    }
    expect(checked).toBeGreaterThan(50)
    expect(problems).toEqual([])
  })

  test("native OpenAI vision models advertise PDF input", () => {
    // Expected values are literal, not read from the catalog, so a wrong catalog fails here.
    for (const id of ["gpt-6-sol", "gpt-6.0-sol", "gpt-6.1-sol"]) {
      const found = models.filter((m) => m.id === id) as Array<ApiModel & { capabilities?: { input: string[]; output: string[] } }>
      expect(found.map((m) => m.providerID)).toEqual(["fuelix-openai"])
      expect([...(found[0]!.capabilities?.input ?? [])].sort()).toEqual(["image", "pdf", "text"])
      expect(found[0]!.capabilities?.output).toEqual(["text"])
    }
    // Documented contract: vision-capable OpenAI models accept PDF files (https://developers.openai.com/api/docs/guides/file-inputs).
    // Every registered native OpenAI vision chat model must carry it.
    const missing: string[] = []
    let vision = 0
    for (const m of models as Array<ApiModel & { capabilities?: { input: string[] } }>) {
      const entry = entryFor(catalog, m.id)
      if (m.providerID !== "fuelix-openai" || entry?.kind !== "chat" || !entry.input?.includes("image")) continue
      vision++
      if (!m.capabilities?.input.includes("pdf")) missing.push(m.id)
    }
    expect(vision).toBeGreaterThan(10)
    expect(missing).toEqual([])
    // A model with no PDF support in the catalog does not gain it.
    const unknown = models.find((m) => m.id === NEW_ID) as (ApiModel & { capabilities?: { input: string[] } }) | undefined
    expect(unknown?.capabilities?.input).not.toContain("pdf")
  })

  test("reasoning variants follow the catalog", () => {
    const opus = models.find((m) => m.providerID === "fuelix-anthropic" && m.id === "claude-opus")
    expect(opus?.variants.length).toBe(5)
    const plain = models.find((m) => entryFor(catalog, m.id)?.reasoning === false)
    expect(plain).toBeDefined()
    expect(plain!.variants.length).toBe(0)
  })

  test("fuelix/kimi-k3.1 registers literal limits, capabilities, and low/high/max variants", () => {
    // Expected values are literal, not read from the catalog, so a wrong catalog fails here.
    const found = models.filter((m) => m.id === "kimi-k3.1") as Array<
      ApiModel & { capabilities?: { tools: boolean; input: string[]; output: string[] } }
    >
    expect(found.map((m) => m.providerID)).toEqual(["fuelix"])
    const kimi = found[0]!
    expect(kimi.limit.context).toBe(1_048_576)
    expect(kimi.limit.output).toBe(131_072)
    expect([...(kimi.capabilities?.input ?? [])].sort()).toEqual(["image", "text"])
    expect(kimi.capabilities?.output).toEqual(["text"])
    expect(kimi.capabilities?.tools).toBe(true)
    expect(kimi.variants).toEqual([
      { id: "low", settings: { reasoningEffort: "low" } },
      { id: "high", settings: { reasoningEffort: "high" } },
      { id: "max", settings: { reasoningEffort: "max" } },
    ])
  })

  test("fuelix/grok-4.7 registers literal limits, capabilities, and no reasoning-effort variants", () => {
    // Expected values are literal, not read from the catalog, so a wrong catalog fails here.
    // The output limit is a temporary safety cap: the maximum output of the model is unknown.
    const found = models.filter((m) => m.id === "grok-4.7") as Array<
      ApiModel & { capabilities?: { tools: boolean; input: string[]; output: string[] } }
    >
    expect(found.map((m) => m.providerID)).toEqual(["fuelix"])
    const grok = found[0]!
    expect(grok.limit.context).toBe(500_000)
    expect(grok.limit.output).toBe(32_000)
    expect([...(grok.capabilities?.input ?? [])].sort()).toEqual(["image", "text"])
    expect(grok.capabilities?.output).toEqual(["text"])
    expect(grok.capabilities?.tools).toBe(true)
    // The Vertex Chat Completions route does not support `reasoning_effort`, so no selectable variants.
    expect(grok.variants).toEqual([])
  })

  test("discovery used the bearer key", () => {
    const discovery = mock.requests.filter((r) => r.method === "GET" && r.path === "/v1/models")
    expect(discovery.length).toBeGreaterThanOrEqual(1)
    for (const request of discovery) expect(request.headers.authorization).toBe(`Bearer ${FAKE_KEY}`)
  })

  test("the key does not appear in provider or model data or in logs", async () => {
    // Only FueliX entries are checked. Built-in providers such as `opencode` expose their own public `apiKey` setting.
    const fresh = await listProviders(server)
    const freshModels = await listModels(server)
    const texts = [
      providersText,
      modelsText,
      JSON.stringify(fresh.providers.filter((p) => isFuelix(p.id))),
      JSON.stringify(freshModels.models.filter((m) => isFuelix(m.providerID))),
    ]
    for (const text of texts) {
      expect(text).not.toContain(FAKE_KEY)
      expect(text.toLowerCase()).not.toContain("apikey")
      expect(text.toLowerCase()).not.toContain("authorization")
    }
    const pluginLines = server
      .logs()
      .split("\n")
      .filter((line) => line.includes("[td-opencode-plugin]"))
    expect(pluginLines.length).toBeGreaterThan(0)
    expect(pluginLines.join("\n")).not.toContain(FAKE_KEY)
    expect(server.logs()).not.toContain(FAKE_KEY)
  })

  test("the server stays healthy", async () => {
    const info = await waitFor(async () => {
      const response = await server.api("GET", "/api/info")
      return response.status === 200 ? response : undefined
    }, 10_000)
    expect(info.status).toBe(200)
  })
})

describe("FueliX plugin hardening in isolated OpenCode servers", () => {
  test("a custom base URL without the opt-in is ignored and the key never goes to it", async () => {
    const mock = startMockFuelix({ models: listedChatIDs() })
    const server = await startIsolatedServer({
      config: { plugins: [pluginEntry({ fuelix: { baseURL: mock.url, keychainService: false, refreshMinutes: 0 } })] },
      env: { FUELIX_API_KEY: FAKE_KEY, TD_OPENCODE_ALLOW_CUSTOM_FUELIX_URL: "0" },
    })
    try {
      const { providers } = await waitFor(async () => {
        const listed = await listProviders(server)
        return listed.providers.some((p) => isFuelix(p.id)) ? listed : undefined
      }, 60_000, "FueliX providers")
      const fuelix = providers.find((p) => p.id === "fuelix")
      expect(fuelix?.settings?.baseURL).toBe("https://api.fuelix.ai")
      await waitFor(async () => (server.logs().includes("fuelix.baseURL is ignored") ? true : undefined), 30_000, "warning")
      expect(mock.requests).toEqual([])
      expect(server.logs()).not.toContain(FAKE_KEY)
    } finally {
      await server.stop()
      mock.stop()
    }
  }, TIMEOUT)

  test("a FueliX provider block with a key in the configuration produces one warning without the key", async () => {
    const mock = startMockFuelix({ models: listedChatIDs() })
    const server = await startIsolatedServer({
      config: {
        plugins: [pluginEntry({ fuelix: { baseURL: mock.url, keychainService: false, refreshMinutes: 0 } })],
        providers: { "fuelix-anthropic": { settings: { apiKey: FAKE_KEY } } },
      },
      env: { FUELIX_API_KEY: FAKE_KEY },
    })
    try {
      await listProviders(server) // Boots the location and runs plugin setup.
      await waitFor(async () => (server.logs().includes("hold a credential") ? true : undefined), 60_000, "stale configuration warning")
      const warnings = server.logs().split("\n").filter((line) => line.includes("hold a credential"))
      expect(warnings.length).toBe(1)
      expect(warnings[0]).toContain("fuelix-anthropic settings.apiKey")
      expect(warnings[0]).not.toContain(FAKE_KEY)
    } finally {
      await server.stop()
      mock.stop()
    }
  }, TIMEOUT)
})
