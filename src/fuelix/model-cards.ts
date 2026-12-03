/**
 * Universal model-card matching, normalization, storage caching, and remote fallback for FueliX models
 * that are not in the bundled `data/fuelix-models.json` catalog.
 *
 * Matching and provider authority rules are pure and shared between OpenCode's in-process upstream registry
 * (`editor.list()`) and the remote fallback (`models.dev/api.json` + `docs.fuelix.ai/docs/model-ranch.md`).
 * Remote fetches never send any FueliX API key or user data.
 */

import type { Plugin } from "@opencode/plugin"
import type { FuelixProviderID } from "./catalog-types.ts"
import type { FetchFn } from "./discovery.ts"
import { EFFORT_VALUES, type VariantSupport } from "./variants.ts"

export const MODEL_CARDS_STORAGE_KEY = "fuelix/model-cards"
export const MODELS_DEV_URL = "https://models.dev/api.json"
export const FUELIX_MODEL_RANCH_URL = "https://docs.fuelix.ai/docs/model-ranch.md"

const MAX_CACHED_CARDS = 200
const EFFORT_SET: ReadonlySet<string> = new Set(EFFORT_VALUES)

export interface ModelCardCostTier {
  readonly tier?: { readonly type: "context"; readonly size: number }
  readonly input: number
  readonly output: number
  readonly cache: { readonly read: number; readonly write: number }
}

export interface ModelCardCapabilities {
  readonly tools?: boolean
  readonly input?: readonly string[]
  readonly output?: readonly string[]
  readonly temperature?: boolean
}

export interface ModelCard {
  readonly name?: string
  readonly limit?: { readonly context: number; readonly input?: number; readonly output: number }
  readonly cost?: readonly ModelCardCostTier[]
  readonly capabilities?: ModelCardCapabilities
  readonly reasoning?: boolean
  readonly variantSupport?: VariantSupport
  readonly released?: number
  readonly compatibility?: { readonly reasoningField?: string }
}

export interface ModelCardTarget {
  readonly providerID: FuelixProviderID
  readonly modelID: string
}

export interface FetchModelCardsInput {
  readonly targets: readonly ModelCardTarget[]
  readonly timeoutMs: number
  readonly disableModelsDev: boolean
}

export type ModelCardFetcher = (input: FetchModelCardsInput) => Promise<Readonly<Record<string, ModelCard>>>

export interface CachedModelCards {
  readonly fetchedAt: string
  readonly cards: Readonly<Record<string, ModelCard>>
}

// ---------------------------------------------------------------------------------------------------------------------
// Provider authority ranking and model-ID normalization (shared by editor.list() and models.dev)
// ---------------------------------------------------------------------------------------------------------------------

/** First-party model makers in deterministic priority order. */
const CANONICAL_MAKERS: readonly string[] = [
  "openai",
  "anthropic",
  "google",
  "meta",
  "xai",
  "mistral",
  "deepseek",
  "moonshotai",
  "cohere",
  "alibaba",
  "qwen",
  "zhipuai",
  "zai",
  "minimax",
  "nvidia",
]

/** Major cloud hosts that distribute canonical models directly. */
const CLOUD_HOSTS: readonly string[] = ["google-vertex", "google-vertex-anthropic", "amazon-bedrock", "azure"]

/** Major multi-vendor aggregators with standardized metadata. */
const MAJOR_AGGREGATORS: readonly string[] = ["openrouter", "vercel", "cloudflare-ai-gateway"]

/**
 * Preferred upstream provider IDs for a FueliX `(providerID, modelID)` pair, most authoritative first.
 * Unknown model families return `[]`, so universal authority ranking still picks the best match in `editor.list()`.
 */
export function preferredUpstreamProviders(providerID: FuelixProviderID, modelID: string): readonly string[] {
  if (providerID === "fuelix-anthropic") return ["anthropic", "google-vertex-anthropic", "amazon-bedrock"]
  if (providerID === "fuelix-openai") return ["openai", "azure", "amazon-bedrock"]
  const id = modelID.toLowerCase()
  if (id.startsWith("gemini") || id.startsWith("gemma")) return ["google", "google-vertex"]
  if (id.startsWith("claude") || id.startsWith("fable") || id.startsWith("mythos")) {
    return ["anthropic", "google-vertex-anthropic", "amazon-bedrock"]
  }
  if (id.startsWith("gpt") || /^o\d/.test(id)) return ["openai", "azure"]
  if (/^(mistral|ministral|codestral|devstral|magistral|pixtral|voxtral)/.test(id)) return ["mistral"]
  if (id.startsWith("deepseek")) return ["deepseek", "alibaba"]
  if (id.startsWith("llama") || id.startsWith("muse")) return ["meta"]
  if (id.startsWith("grok")) return ["xai", "google-vertex"]
  if (id.startsWith("kimi")) return ["moonshotai", "amazon-bedrock"]
  if (id.startsWith("ergo") || id.startsWith("nova")) return ["amazon-bedrock"]
  if (id.startsWith("qwen") || id.startsWith("qwq")) return ["alibaba", "qwen"]
  if (id.startsWith("glm")) return ["zhipuai", "zai"]
  if (id.startsWith("minimax")) return ["minimax"]
  if (id.startsWith("command")) return ["cohere"]
  return []
}

/** Lower rank wins. Preferred vendor > canonical maker > cloud host > opencode > major aggregator > others. */
export function providerAuthorityRank(upstreamProviderID: string, preferred: readonly string[]): number {
  const prefIdx = preferred.indexOf(upstreamProviderID)
  if (prefIdx >= 0) return prefIdx
  const makerIdx = CANONICAL_MAKERS.indexOf(upstreamProviderID)
  if (makerIdx >= 0) return 20 + makerIdx
  const cloudIdx = CLOUD_HOSTS.indexOf(upstreamProviderID)
  if (cloudIdx >= 0) return 100 + cloudIdx
  if (upstreamProviderID === "opencode") return 200
  const aggIdx = MAJOR_AGGREGATORS.indexOf(upstreamProviderID)
  if (aggIdx >= 0) return 300 + aggIdx
  return 1000
}

/**
 * Deployment and regional suffixes that FueliX appends to an underlying model ID.
 * Never includes model tiers or sizes (`-mini`, `-nano`, `-flash`, `-pro`, `-lite`, `-preview`, `-saif`),
 * which identify distinct models with different prices and limits.
 */
const DEPLOYMENT_SUFFIXES: readonly string[] = [
  "-content-filter",
  "-anthropic",
  "-bedrock",
  "-canada",
  "-vertex",
  "-global",
  "-legacy",
  "-openai",
  "-google",
  "-azure",
  "-prod",
  "-ptu",
  "-ca",
  "-us",
  "-eu",
]

function swapDigitSeparators(id: string): string[] {
  const out: string[] = []
  const dotToDash = id.replace(/(\d)\.(\d)/g, "$1-$2")
  if (dotToDash !== id) out.push(dotToDash)
  const dashToDot = id.replace(/(\d)-(\d)/g, "$1.$2")
  if (dashToDot !== id) out.push(dashToDot)
  return out
}

/**
 * Generates ordered, deduplicated lowercase candidate lookup keys for a FueliX model ID,
 * from most specific (exact ID) to safest fallback (deployment suffix / date / FueliX alias / version separator).
 */
export function candidateModelIDs(modelID: string): readonly string[] {
  const low = modelID.trim().toLowerCase()
  if (!low) return []
  const result: string[] = []
  const add = (value: string) => {
    if (value.length >= 2 && !result.includes(value)) result.push(value)
  }

  add(low)

  // Tier 1: strip FueliX deployment/region suffixes (up to 3 stacked suffixes).
  const stems: string[] = [low]
  let cur = low
  for (let pass = 0; pass < 3; pass++) {
    let changed = false
    for (const suffix of DEPLOYMENT_SUFFIXES) {
      if (cur.endsWith(suffix) && cur.length > suffix.length + 2) {
        cur = cur.slice(0, -suffix.length)
        add(cur)
        stems.push(cur)
        changed = true
        break
      }
    }
    if (!changed) break
  }

  // Tier 2: FueliX Claude shorthand aliases (`cursor-c-sonnet-5` -> `claude-sonnet-5`, `c-haiku-4-5` -> `claude-haiku-4-5`).
  for (const stem of [...stems]) {
    let rewritten: string | undefined
    if (stem.startsWith("cursor-c-")) rewritten = `claude-${stem.slice("cursor-c-".length)}`
    else if (/^c-(haiku|sonnet|opus|fable|mythos)-/.test(stem)) rewritten = `claude-${stem.slice(2)}`
    if (rewritten) {
      add(rewritten)
      stems.push(rewritten)
    }
  }

  // Tier 3: strip trailing ISO date snapshot (`-YYYY-MM-DD` or `-YYYYMMDD`).
  for (const stem of [...stems]) {
    const noDate = stem.replace(/-(?:20\d{2}-\d{2}-\d{2}|20\d{6})$/, "")
    if (noDate !== stem && noDate.length >= 3) {
      add(noDate)
      stems.push(noDate)
    }
  }

  // Tier 4: digit version separator swaps (`4.6` <-> `4-6`, `1.0` <-> `1-0`).
  for (const stem of stems) {
    for (const alt of swapDigitSeparators(stem)) add(alt)
  }

  return result
}

export interface IndexKey {
  readonly key: string
  /** 0 = exact ID, 1 = canonical vendor/global prefix or @default, 2 = regional cloud prefix, 3 = separator alt. */
  readonly tier: number
}

const BEDROCK_GLOBAL_RE = /^global\.[a-z0-9-]+\.(.+)$/
const BEDROCK_REGIONAL_RE = /^(?:us|eu|ap|ca|jp|in|au)\.[a-z0-9-]+\.(.+)$/
const BEDROCK_VENDOR_RE = /^[a-z0-9-]+\.(.+)$/

/**
 * Produces normalized lookup keys for an upstream provider's model entry so FueliX bare IDs match
 * exact IDs, vendor-prefixed IDs (`amazon/ergo-1.0`), Bedrock IDs (`global.amazon.ergo-1.0`),
 * Vertex IDs (`claude-haiku-5-5@default`), and `canonical_model_id` values.
 */
export function upstreamIndexKeys(providerID: string, rawModelID: string, canonicalID?: string): readonly IndexKey[] {
  const best = new Map<string, number>()
  const add = (key: string, tier: number) => {
    const clean = key.trim().toLowerCase()
    if (!clean) return
    const prev = best.get(clean)
    if (prev === undefined || tier < prev) best.set(clean, tier)
  }

  const low = rawModelID.trim().toLowerCase()
  if (low) {
    add(low, 0)
    // Strip Bedrock AWS version suffix (`-v1:0`) as a secondary bare form.
    const noAwsVer = low.replace(/-v\d+:\d+$/, "")
    if (noAwsVer !== low) add(noAwsVer, 2)

    for (const form of noAwsVer !== low ? [low, noAwsVer] : [low]) {
      const slash = form.lastIndexOf("/")
      if (slash >= 0 && slash < form.length - 1) {
        const bare = form.slice(slash + 1)
        add(bare, 1)
        if (bare.endsWith("@default")) add(bare.slice(0, -"@default".length), 1)
      }
      if (form.endsWith("@default")) {
        add(form.slice(0, -"@default".length), 1)
      }
      const globalMatch = BEDROCK_GLOBAL_RE.exec(form)
      if (globalMatch?.[1]) add(globalMatch[1], 1)
      const regionalMatch = BEDROCK_REGIONAL_RE.exec(form)
      if (regionalMatch?.[1]) add(regionalMatch[1], 2)
      if (providerID === "amazon-bedrock" && !globalMatch && !regionalMatch) {
        const bareVendor = BEDROCK_VENDOR_RE.exec(form)
        if (bareVendor?.[1]) add(bareVendor[1], 2)
      }
    }
  }

  if (typeof canonicalID === "string" && canonicalID.trim() !== "") {
    const canon = canonicalID.trim().toLowerCase()
    const slash = canon.lastIndexOf("/")
    const bare = slash >= 0 ? canon.slice(slash + 1) : canon
    if (bare) add(bare, 1)
  }

  // Add digit-separator alternates at tier 3.
  for (const [key] of [...best.entries()]) {
    for (const alt of swapDigitSeparators(key)) add(alt, 3)
  }

  return [...best.entries()].map(([key, tier]) => ({ key, tier }))
}

const REGION_HOST_TAG_RE =
  /\s*\((?:global|us|eu|apac|ca|jp|in|aws bedrock|bedrock|vertex|vertex ai|google vertex|meta|openai|anthropic|google)\)\s*$/i

/** Strips cloud-region and reseller tags like `" (Global)"` or `" (US)"` from an upstream display name. */
export function cleanDisplayName(name: string): string {
  let cleaned = name.trim()
  for (let i = 0; i < 2; i++) {
    const next = cleaned.replace(REGION_HOST_TAG_RE, "").trim()
    if (next === cleaned || next === "") break
    cleaned = next
  }
  return cleaned
}

// ---------------------------------------------------------------------------------------------------------------------
// Validation & sanitization
// ---------------------------------------------------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const isPositiveInt = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value > 0
const isPrice = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0
const isNonEmptyStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string" && item.length > 0)

function sanitizeCostTiers(value: unknown): ModelCardCostTier[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const tiers: ModelCardCostTier[] = []
  for (const item of value) {
    if (!isRecord(item)) return undefined
    if (!isPrice(item.input) || !isPrice(item.output)) return undefined
    const cache = isRecord(item.cache) ? item.cache : undefined
    const read = cache && isPrice(cache.read) ? cache.read : 0
    const write = cache && isPrice(cache.write) ? cache.write : 0
    let tier: { readonly type: "context"; readonly size: number } | undefined
    if (item.tier !== undefined) {
      if (!isRecord(item.tier) || item.tier.type !== "context" || !isPositiveInt(item.tier.size)) return undefined
      tier = { type: "context", size: item.tier.size }
    }
    tiers.push({ ...(tier ? { tier } : {}), input: item.input, output: item.output, cache: { read, write } })
  }
  return tiers.length > 0 ? tiers : undefined
}

function sanitizeVariantSupport(value: unknown): VariantSupport | undefined {
  if (!isRecord(value)) return undefined
  if (value.type === "effort") {
    if (value.values === undefined) return { type: "effort" }
    if (!Array.isArray(value.values)) return undefined
    const clean = value.values.filter((item): item is string => typeof item === "string" && EFFORT_SET.has(item))
    const unique = [...new Set(clean)]
    return unique.length > 0 ? { type: "effort", values: unique } : undefined
  }
  if (value.type === "budget_tokens") {
    const min = isPositiveInt(value.min) ? value.min : undefined
    const max = isPositiveInt(value.max) ? value.max : undefined
    return { type: "budget_tokens", ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) }
  }
  return undefined
}

/** Validates and copies a `ModelCard`, dropping invalid fields rather than throwing. Returns `undefined` when empty. */
export function sanitizeModelCard(value: unknown): ModelCard | undefined {
  if (!isRecord(value)) return undefined
  const card: Record<string, unknown> = {}

  if (typeof value.name === "string" && value.name.trim() !== "") {
    card.name = cleanDisplayName(value.name)
  }
  if (isRecord(value.limit) && isPositiveInt(value.limit.context) && isPositiveInt(value.limit.output)) {
    card.limit = {
      context: value.limit.context,
      output: value.limit.output,
      ...(isPositiveInt(value.limit.input) ? { input: value.limit.input } : {}),
    }
  }
  const cost = sanitizeCostTiers(value.cost)
  if (cost) card.cost = cost

  if (isRecord(value.capabilities)) {
    const cap: Record<string, unknown> = {}
    if (typeof value.capabilities.tools === "boolean") cap.tools = value.capabilities.tools
    if (isNonEmptyStringArray(value.capabilities.input)) cap.input = [...new Set(value.capabilities.input)]
    if (isNonEmptyStringArray(value.capabilities.output)) cap.output = [...new Set(value.capabilities.output)]
    if (typeof value.capabilities.temperature === "boolean") cap.temperature = value.capabilities.temperature
    if (Object.keys(cap).length > 0) card.capabilities = cap
  }
  if (typeof value.reasoning === "boolean") card.reasoning = value.reasoning
  const support = sanitizeVariantSupport(value.variantSupport)
  if (support) card.variantSupport = support

  if (typeof value.released === "number" && Number.isFinite(value.released) && value.released > 0) {
    card.released = value.released
  }
  if (isRecord(value.compatibility) && typeof value.compatibility.reasoningField === "string" && value.compatibility.reasoningField !== "") {
    card.compatibility = { reasoningField: value.compatibility.reasoningField }
  }

  return Object.keys(card).length > 0 ? (card as ModelCard) : undefined
}

// ---------------------------------------------------------------------------------------------------------------------
// models.dev parser
// ---------------------------------------------------------------------------------------------------------------------

interface ModelsDevCandidate {
  readonly providerID: string
  readonly modelID: string
  readonly matchTier: number
  readonly raw: Record<string, unknown>
}

function parseReleaseDate(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value
  if (typeof value !== "string" || value.trim() === "") return undefined
  const normalized = /^\d{4}-\d{2}$/.test(value.trim()) ? `${value.trim()}-01` : value.trim()
  const ms = Date.parse(normalized)
  return Number.isFinite(ms) && ms > 0 ? ms : undefined
}

function parseModelsDevCost(raw: unknown): ModelCardCostTier[] | undefined {
  if (!isRecord(raw) || !isPrice(raw.input) || !isPrice(raw.output)) return undefined
  const baseRead = isPrice(raw.cache_read) ? raw.cache_read : 0
  const baseWrite = isPrice(raw.cache_write) ? raw.cache_write : 0
  const tiers: ModelCardCostTier[] = [{ input: raw.input, output: raw.output, cache: { read: baseRead, write: baseWrite } }]

  const rawTiers = Array.isArray(raw.tiers) ? raw.tiers : undefined
  if (rawTiers && rawTiers.length > 0) {
    const extra: ModelCardCostTier[] = []
    for (const item of rawTiers) {
      if (!isRecord(item) || !isRecord(item.tier) || item.tier.type !== "context" || !isPositiveInt(item.tier.size)) continue
      if (!isPrice(item.input) || !isPrice(item.output)) continue
      extra.push({
        tier: { type: "context", size: item.tier.size },
        input: item.input,
        output: item.output,
        cache: {
          read: isPrice(item.cache_read) ? item.cache_read : baseRead,
          write: isPrice(item.cache_write) ? item.cache_write : baseWrite,
        },
      })
    }
    extra.sort((a, b) => (a.tier?.size ?? 0) - (b.tier?.size ?? 0))
    tiers.push(...extra)
  } else if (isRecord(raw.context_over_200k) && isPrice(raw.context_over_200k.input) && isPrice(raw.context_over_200k.output)) {
    tiers.push({
      tier: { type: "context", size: 200_000 },
      input: raw.context_over_200k.input,
      output: raw.context_over_200k.output,
      cache: {
        read: isPrice(raw.context_over_200k.cache_read) ? raw.context_over_200k.cache_read : baseRead,
        write: isPrice(raw.context_over_200k.cache_write) ? raw.context_over_200k.cache_write : baseWrite,
      },
    })
  }
  return tiers
}

function parseModelsDevReasoning(raw: Record<string, unknown>): { reasoning?: boolean; variantSupport?: VariantSupport } {
  if (raw.reasoning === false) return { reasoning: false }
  const options = Array.isArray(raw.reasoning_options) ? raw.reasoning_options : undefined
  if (options) {
    let effortValues: string[] | undefined
    let budget: VariantSupport | undefined
    let hasToggle = false
    for (const opt of options) {
      if (!isRecord(opt)) continue
      if (opt.type === "effort" && Array.isArray(opt.values)) {
        const values = opt.values.filter((item): item is string => typeof item === "string" && EFFORT_SET.has(item))
        if (values.length > 0) effortValues = [...new Set(values)]
      } else if (opt.type === "budget_tokens") {
        budget = {
          type: "budget_tokens",
          ...(isPositiveInt(opt.min) ? { min: opt.min } : { min: 1024 }),
          ...(isPositiveInt(opt.max) ? { max: opt.max } : {}),
        }
      } else if (opt.type === "toggle") {
        hasToggle = true
      }
    }
    if (effortValues && effortValues.some((value) => value !== "none")) {
      const withNone = hasToggle && !effortValues.includes("none") ? ["none", ...effortValues] : effortValues
      return { reasoning: true, variantSupport: { type: "effort", values: withNone } }
    }
    if (budget) return { reasoning: true, variantSupport: budget }
    if (hasToggle) return { reasoning: false }
    if (raw.reasoning === true && options.length === 0) return { reasoning: false }
  }
  if (raw.reasoning === true) return { reasoning: true }
  return {}
}

function modelsDevEntryToCard(raw: Record<string, unknown>): ModelCard | undefined {
  const modalities = isRecord(raw.modalities) ? raw.modalities : undefined
  const limitRaw = isRecord(raw.limit) ? raw.limit : undefined
  const interleaved = isRecord(raw.interleaved) ? raw.interleaved : undefined
  const reasoning = parseModelsDevReasoning(raw)

  const capabilities: Record<string, unknown> = {}
  if (typeof raw.tool_call === "boolean") capabilities.tools = raw.tool_call
  if (modalities && isNonEmptyStringArray(modalities.input)) capabilities.input = modalities.input
  if (modalities && isNonEmptyStringArray(modalities.output)) capabilities.output = modalities.output
  if (typeof raw.temperature === "boolean") capabilities.temperature = raw.temperature

  return sanitizeModelCard({
    ...(typeof raw.name === "string" ? { name: raw.name } : {}),
    ...(limitRaw ? { limit: limitRaw } : {}),
    ...(parseModelsDevCost(raw.cost) ? { cost: parseModelsDevCost(raw.cost) } : {}),
    ...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
    ...(reasoning.reasoning !== undefined ? { reasoning: reasoning.reasoning } : {}),
    ...(reasoning.variantSupport ? { variantSupport: reasoning.variantSupport } : {}),
    ...(parseReleaseDate(raw.release_date) ? { released: parseReleaseDate(raw.release_date) } : {}),
    ...(typeof interleaved?.field === "string" ? { compatibility: { reasoningField: interleaved.field } } : {}),
  })
}

function hasSaneLimit(limit: ModelCard["limit"]): boolean {
  return limit !== undefined && limit.context > 0 && limit.output > 0 && limit.output < limit.context
}

/** Merges fields from a ranked list of cards (best first), filling each missing field from the highest-ranked donor. */
export function mergeRankedCards(cards: readonly { readonly card: ModelCard; readonly rank: number }[]): ModelCard | undefined {
  if (cards.length === 0) return undefined
  let name: string | undefined
  let limit: ModelCard["limit"] | undefined
  let fallbackLimit: ModelCard["limit"] | undefined
  let cost: ModelCard["cost"] | undefined
  let capabilities: ModelCardCapabilities | undefined
  let reasoning: boolean | undefined
  let variantSupport: VariantSupport | undefined
  let released: number | undefined
  let compatibility: ModelCard["compatibility"] | undefined

  for (const { card, rank } of cards) {
    if (!name && card.name) name = card.name
    if (!limit && hasSaneLimit(card.limit)) limit = card.limit
    if (!fallbackLimit && card.limit) fallbackLimit = card.limit
    if (!cost && card.cost && card.cost.length > 0) cost = card.cost
    if (!capabilities && card.capabilities && card.capabilities.input && card.capabilities.output) {
      capabilities = card.capabilities
    }
    if (reasoning === undefined && card.reasoning !== undefined) {
      // Untrusted generic aggregators sometimes omit variants; accept their `false` only if no better provider exists.
      if (card.reasoning === true || rank < 1000) {
        reasoning = card.reasoning
        variantSupport = card.variantSupport
      }
    }
    if (released === undefined && card.released !== undefined) released = card.released
    if (!compatibility && card.compatibility?.reasoningField) compatibility = card.compatibility
  }
  if (reasoning === undefined) {
    const anyReasoning = cards.find((item) => item.card.reasoning !== undefined)
    if (anyReasoning) {
      reasoning = anyReasoning.card.reasoning
      variantSupport = anyReasoning.card.variantSupport
    }
  }
  if (!capabilities) {
    const anyCap = cards.find((item) => item.card.capabilities !== undefined)
    if (anyCap) capabilities = anyCap.card.capabilities
  }

  return sanitizeModelCard({
    ...(name ? { name } : {}),
    ...(limit ?? fallbackLimit ? { limit: limit ?? fallbackLimit } : {}),
    ...(cost ? { cost } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(variantSupport ? { variantSupport } : {}),
    ...(released !== undefined ? { released } : {}),
    ...(compatibility ? { compatibility } : {}),
  })
}

/**
 * Extracts compact `ModelCard` objects for the requested FueliX targets from a parsed `models.dev/api.json` payload.
 * Never retains unmatched models.
 */
export function extractCardsFromModelsDev(
  raw: unknown,
  targets: readonly ModelCardTarget[],
  extraAliases?: ReadonlyMap<string, readonly string[]>,
): Record<string, ModelCard> {
  if (!isRecord(raw) || targets.length === 0) return {}

  const index = new Map<string, ModelsDevCandidate[]>()
  for (const [providerID, providerValue] of Object.entries(raw)) {
    if (providerID.startsWith("fuelix") || !isRecord(providerValue) || !isRecord(providerValue.models)) continue
    for (const [modelID, modelValue] of Object.entries(providerValue.models)) {
      if (!isRecord(modelValue)) continue
      const canonical = typeof modelValue.canonical_model_id === "string" ? modelValue.canonical_model_id : undefined
      for (const { key, tier } of upstreamIndexKeys(providerID, modelID, canonical)) {
        const list = index.get(key)
        const item: ModelsDevCandidate = { providerID, modelID, matchTier: tier, raw: modelValue }
        if (list) list.push(item)
        else index.set(key, [item])
      }
    }
  }

  const out: Record<string, ModelCard> = {}
  for (const target of targets) {
    const queries = [...candidateModelIDs(target.modelID)]
    for (const alias of extraAliases?.get(target.modelID) ?? []) {
      for (const q of candidateModelIDs(alias)) {
        if (!queries.includes(q)) queries.push(q)
      }
    }
    const preferred = preferredUpstreamProviders(target.providerID, target.modelID)
    for (const query of queries) {
      const hits = index.get(query)
      if (!hits || hits.length === 0) continue
      const ranked = hits
        .map((hit) => {
          const card = modelsDevEntryToCard(hit.raw)
          if (!card) return undefined
          const authority = providerAuthorityRank(hit.providerID, preferred)
          const score =
            authority * 10 +
            hit.matchTier * 2 +
            (card.cost && card.cost.length > 0 ? 0 : 400) +
            (hasSaneLimit(card.limit) ? 0 : 200)
          return { card, rank: authority, score, providerID: hit.providerID, modelID: hit.modelID }
        })
        .filter((item): item is NonNullable<typeof item> => item !== undefined)
        .sort(
          (a, b) =>
            a.score - b.score || a.providerID.localeCompare(b.providerID) || a.modelID.localeCompare(b.modelID),
        )
      const merged = mergeRankedCards(ranked)
      if (merged) {
        out[target.modelID] = merged
        break
      }
    }
  }
  return out
}

// ---------------------------------------------------------------------------------------------------------------------
// FueliX public Model Inventory (`docs.fuelix.ai/docs/model-ranch.md`) parser
// ---------------------------------------------------------------------------------------------------------------------

export interface FuelixRanchEntry {
  readonly card: ModelCard
  /** Sibling FueliX aliases and underlying model IDs (e.g. `gemma-4-31b-it` for `gemma-4-saif`). */
  readonly lookupAliases: readonly string[]
  /** True when FueliX lists the deployment as `Text only` (no vision/reasoning). */
  readonly textOnly: boolean
}

function splitMarkdownRow(line: string): string[] {
  const trimmed = line.trim()
  if (!trimmed.startsWith("|")) return []
  const body = trimmed.endsWith("|") ? trimmed.slice(1, -1) : trimmed.slice(1)
  return body.split("|").map((cell) => cell.trim())
}

function stripBold(cell: string): string {
  return cell.replace(/\*\*/g, "").replace(/\\\*/g, "*").trim()
}

function parseBacktickTokens(cell: string): string[] {
  const tokens: string[] = []
  for (const match of cell.matchAll(/`([^`]+)`/g)) {
    const token = match[1]?.trim()
    if (token && !tokens.includes(token)) tokens.push(token)
  }
  return tokens
}

function parseDollarPerMillion(cell: string): { readonly price: number; readonly contextOver?: number } | undefined {
  const trimmed = cell.trim()
  if (!trimmed || trimmed === "-" || /^tbd$/i.test(trimmed) || /contact sales/i.test(trimmed) || /\/image/i.test(trimmed)) {
    return undefined
  }
  if (/^free$/i.test(trimmed)) return { price: 0 }
  const priceMatch = /\$\s*([0-9]+(?:\.[0-9]+)?)\s*\/\s*M/i.exec(trimmed)
  if (!priceMatch?.[1]) return undefined
  const price = Number(priceMatch[1])
  if (!Number.isFinite(price) || price < 0) return undefined
  const tierMatch = />\s*([0-9]+)\s*k/i.exec(trimmed)
  const contextOver = tierMatch?.[1] ? Number(tierMatch[1]) * 1000 : undefined
  return contextOver !== undefined && Number.isInteger(contextOver) && contextOver > 0 ? { price, contextOver } : { price }
}

function parseRanchCapabilities(cell: string): {
  readonly input?: readonly string[]
  readonly tools?: boolean
  readonly reasoning?: boolean
  readonly textOnly: boolean
} {
  const low = cell.toLowerCase()
  if (!low || low === "-") return { textOnly: false }
  if (low.includes("text only")) return { input: ["text"], reasoning: false, textOnly: true }
  const input: string[] = ["text"]
  if (low.includes("vision") || low.includes("image")) input.push("image")
  if (low.includes("pdf")) input.push("pdf")
  if (low.includes("audio")) input.push("audio")
  if (low.includes("video")) input.push("video")
  return {
    input,
    tools: low.includes("tools"),
    reasoning: low.includes("reasoning"),
    textOnly: false,
  }
}

interface CachePricingRow {
  readonly cacheRead?: number
  readonly cacheWrite?: number
  readonly longCacheRead?: number
  readonly longCacheWrite?: number
}

/**
 * Parses FueliX's public Model Inventory Markdown (`https://docs.fuelix.ai/docs/model-ranch.md`).
 * Extracts chat model pricing, cache pricing, long-context tiers, capabilities, and alias/underlying model IDs.
 * Never throws: unrecognized sections or changed layouts return an empty or partial map.
 */
export function parseFuelixModelRanch(markdown: string): ReadonlyMap<string, FuelixRanchEntry> {
  const lines = markdown.split(/\r?\n/)
  const cacheByModel = new Map<string, CachePricingRow>()
  interface RawChatRow {
    readonly modelName: string
    readonly aliases: readonly string[]
    readonly lookupAliases: readonly string[]
    readonly caps: ReturnType<typeof parseRanchCapabilities>
    readonly allowGroupCache: boolean
    readonly inputCost?: number
    readonly outputCost?: number
    readonly longInput?: { readonly price: number; readonly contextOver?: number }
    readonly longOutput?: { readonly price: number; readonly contextOver?: number }
  }
  const chatRows: RawChatRow[] = []

  let topSection = ""
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!.trim()
    if (line.startsWith("## ")) {
      topSection = line.slice(3).trim().toLowerCase()
      i++
      continue
    }
    if (!line.startsWith("|")) {
      i++
      continue
    }
    const headers = splitMarkdownRow(line).map((h) => h.toLowerCase())
    const divider = lines[i + 1]?.trim() ?? ""
    if (!divider.startsWith("|") || !divider.includes("---")) {
      i++
      continue
    }
    i += 2

    const isChatTable = topSection.includes("chat") && headers.includes("model") && headers.includes("alias")
    const isCacheTable = topSection.includes("prompt cache") && headers.includes("model")

    let prevModelName = ""
    let prevCaps: ReturnType<typeof parseRanchCapabilities> = { textOnly: false }
    let prevInputCost: number | undefined

    while (i < lines.length && lines[i]!.trim().startsWith("|")) {
      const cells = splitMarkdownRow(lines[i]!)
      i++
      const col = (name: string) => {
        const idx = headers.indexOf(name)
        return idx >= 0 ? (cells[idx] ?? "") : ""
      }

      if (isCacheTable) {
        const name = stripBold(col("model")).toLowerCase()
        if (!name || name === "↳") continue
        const cacheWrite = parseDollarPerMillion(col("cache write"))?.price
        const cacheRead = parseDollarPerMillion(col("cache read"))?.price
        const longCacheWrite = parseDollarPerMillion(col("long-context cache write"))?.price
        const longCacheRead = parseDollarPerMillion(col("long-context cache read"))?.price
        if (cacheWrite !== undefined || cacheRead !== undefined || longCacheWrite !== undefined || longCacheRead !== undefined) {
          cacheByModel.set(name, {
            ...(cacheRead !== undefined ? { cacheRead } : {}),
            ...(cacheWrite !== undefined ? { cacheWrite } : {}),
            ...(longCacheRead !== undefined ? { longCacheRead } : {}),
            ...(longCacheWrite !== undefined ? { longCacheWrite } : {}),
          })
        }
        continue
      }

      if (!isChatTable) continue
      const rawName = stripBold(col("model"))
      const isContinuation = rawName === "↳" || rawName === ""
      const modelName = isContinuation ? prevModelName : rawName
      if (!modelName) continue

      const aliases = parseBacktickTokens(col("alias"))
      if (aliases.length === 0) continue

      const capCell = col("capabilities")
      const caps = isContinuation && (!capCell || capCell === "-") ? prevCaps : parseRanchCapabilities(capCell)
      const underlying = parseBacktickTokens(col("model id"))

      const inputCost = parseDollarPerMillion(col("input cost"))?.price
      const outputCost = parseDollarPerMillion(col("output cost"))?.price
      const longInput = parseDollarPerMillion(col("long-context input"))
      const longOutput = parseDollarPerMillion(col("long-context output"))

      if (!isContinuation) {
        prevModelName = modelName
        prevCaps = caps
        prevInputCost = inputCost
      }

      // A continuation row with a different base price (e.g. Gemini 4 Neon under Gemini 4) must not inherit
      // the parent row's prompt-cache rate; let models.dev supply its cache price instead.
      const allowGroupCache = !isContinuation || (inputCost !== undefined && inputCost === prevInputCost)

      // Keep sibling aliases scoped to the same row (different continuation rows can list distinct models in one family).
      const lookupAliases = [...new Set([...underlying, ...aliases])]

      chatRows.push({
        modelName,
        aliases,
        lookupAliases,
        caps,
        allowGroupCache,
        ...(inputCost !== undefined ? { inputCost } : {}),
        ...(outputCost !== undefined ? { outputCost } : {}),
        ...(longInput ? { longInput } : {}),
        ...(longOutput ? { longOutput } : {}),
      })
    }
  }

  const map = new Map<string, FuelixRanchEntry>()
  for (const row of chatRows) {
    const cache = row.allowGroupCache ? cacheByModel.get(row.modelName.toLowerCase()) : undefined
    let cost: ModelCardCostTier[] | undefined
    if (row.inputCost !== undefined && row.outputCost !== undefined) {
      const baseRead = cache?.cacheRead ?? 0
      const baseWrite = cache?.cacheWrite ?? 0
      cost = [{ input: row.inputCost, output: row.outputCost, cache: { read: baseRead, write: baseWrite } }]
      const contextOver = row.longInput?.contextOver ?? row.longOutput?.contextOver
      if (contextOver && (row.longInput !== undefined || row.longOutput !== undefined)) {
        const tierInput = row.longInput?.price ?? row.inputCost
        const tierOutput = row.longOutput?.price ?? row.outputCost
        const tierRead = cache?.longCacheRead ?? baseRead
        const tierWrite = cache?.longCacheWrite ?? baseWrite
        if (tierInput !== row.inputCost || tierOutput !== row.outputCost || tierRead !== baseRead || tierWrite !== baseWrite) {
          cost.push({
            tier: { type: "context", size: contextOver },
            input: tierInput,
            output: tierOutput,
            cache: { read: tierRead, write: tierWrite },
          })
        }
      }
    }

    const capabilities: Record<string, unknown> = {}
    if (row.caps.input) capabilities.input = row.caps.input
    if (row.caps.input) capabilities.output = ["text"]
    if (row.caps.tools !== undefined) capabilities.tools = row.caps.tools

    const card = sanitizeModelCard({
      name: row.modelName,
      ...(cost ? { cost } : {}),
      ...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
      ...(row.caps.reasoning !== undefined ? { reasoning: row.caps.reasoning } : {}),
    })
    if (!card) continue

    for (const alias of row.aliases) {
      const key = alias.toLowerCase()
      const existing = map.get(key)
      // Prefer the entry that carries a price (or the higher input price, matching FueliX catalog policy).
      const existingInput = existing?.card.cost?.[0]?.input ?? -1
      const nextInput = card.cost?.[0]?.input ?? -1
      if (!existing || nextInput > existingInput) {
        map.set(key, {
          card,
          lookupAliases: row.lookupAliases.filter((item) => item.toLowerCase() !== key),
          textOnly: row.caps.textOnly,
        })
      }
    }
  }
  return map
}

/**
 * Merges a FueliX Model Inventory entry (authoritative FueliX pricing and SAIF capabilities)
 * with a `models.dev` model card (limits, reasoning effort levels, full modalities, release timestamp).
 */
export function mergeRanchAndModelsDev(
  ranch: FuelixRanchEntry | undefined,
  modelsDev: ModelCard | undefined,
): ModelCard | undefined {
  if (!ranch) return modelsDev
  if (!modelsDev) return ranch.card

  // FueliX pricing wins when present, with cache rates falling back from models.dev when the ranch table omits them.
  let cost: readonly ModelCardCostTier[] | undefined = modelsDev.cost
  if (ranch.card.cost && ranch.card.cost.length > 0) {
    const mdBase = modelsDev.cost?.[0]
    cost = ranch.card.cost.map((tier, idx) => {
      const mdTier = idx === 0 ? mdBase : modelsDev.cost?.find((item) => item.tier?.size === tier.tier?.size) ?? mdBase
      return {
        ...tier,
        cache: {
          read: tier.cache.read > 0 ? tier.cache.read : (mdTier?.cache.read ?? 0),
          write: tier.cache.write > 0 ? tier.cache.write : (mdTier?.cache.write ?? 0),
        },
      }
    })
  }

  // For SAIF "Text only" deployments (e.g. `gemma-4-saif`), keep FueliX's text-only modalities and reasoning: false.
  const capabilities = ranch.textOnly
    ? {
        tools: modelsDev.capabilities?.tools ?? ranch.card.capabilities?.tools,
        input: ["text"],
        output: ["text"],
        ...(modelsDev.capabilities?.temperature !== undefined ? { temperature: modelsDev.capabilities.temperature } : {}),
      }
    : (modelsDev.capabilities ?? ranch.card.capabilities)

  const reasoning = ranch.textOnly ? false : (modelsDev.reasoning ?? ranch.card.reasoning)
  const variantSupport = ranch.textOnly ? undefined : modelsDev.variantSupport

  const name = ranch.textOnly ? (ranch.card.name ?? modelsDev.name) : (modelsDev.name ?? ranch.card.name)

  return sanitizeModelCard({
    ...(name ? { name } : {}),
    ...(modelsDev.limit ? { limit: modelsDev.limit } : {}),
    ...(cost ? { cost } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(variantSupport ? { variantSupport } : {}),
    ...(modelsDev.released !== undefined ? { released: modelsDev.released } : {}),
    ...(modelsDev.compatibility ? { compatibility: modelsDev.compatibility } : {}),
  })
}

// ---------------------------------------------------------------------------------------------------------------------
// Compact storage cache (`ctx.storage["fuelix/model-cards"]`)
// ---------------------------------------------------------------------------------------------------------------------

export async function readCachedModelCards(
  storage: Pick<Plugin.Context["storage"], "get">,
): Promise<CachedModelCards | undefined> {
  try {
    const raw = await storage.get(MODEL_CARDS_STORAGE_KEY)
    if (!isRecord(raw) || !isRecord(raw.cards)) return undefined
    const cards: Record<string, ModelCard> = {}
    for (const [id, entry] of Object.entries(raw.cards)) {
      if (typeof id !== "string" || id === "") continue
      const clean = sanitizeModelCard(entry)
      if (clean) cards[id] = clean
    }
    return { fetchedAt: typeof raw.fetchedAt === "string" ? raw.fetchedAt : "", cards }
  } catch {
    return undefined
  }
}

export async function writeCachedModelCards(
  storage: Pick<Plugin.Context["storage"], "set">,
  cards: Readonly<Record<string, ModelCard>>,
  fetchedAt: Date,
): Promise<void> {
  const trimmed: Record<string, ModelCard> = {}
  for (const id of Object.keys(cards).sort().slice(0, MAX_CACHED_CARDS)) {
    const clean = sanitizeModelCard(cards[id])
    if (clean) trimmed[id] = clean
  }
  await storage.set(MODEL_CARDS_STORAGE_KEY, { fetchedAt: fetchedAt.toISOString(), cards: trimmed } as unknown as Parameters<typeof storage.set>[1])
}

// ---------------------------------------------------------------------------------------------------------------------
// Default remote fallback fetcher (zero auth headers; fixed public URLs)
// ---------------------------------------------------------------------------------------------------------------------

export interface RemoteFetcherDeps {
  readonly fetch?: FetchFn
  readonly modelsDevURL?: string
  readonly modelRanchURL?: string
}

async function fetchWithTimeout(doFetch: FetchFn, url: string, accept: string, timeoutMs: number): Promise<Response | undefined> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await doFetch(url, { method: "GET", headers: { accept }, signal: controller.signal })
    return response.ok ? response : undefined
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Fetches model cards for unresolved FueliX models from FueliX's public Model Inventory (`docs.fuelix.ai`) and
 * `models.dev/api.json`. Never sends an `Authorization` header or any FueliX credential. Never throws.
 */
export function createRemoteModelCardFetcher(deps: RemoteFetcherDeps = {}): ModelCardFetcher {
  const doFetch: FetchFn = deps.fetch ?? ((input, init) => fetch(input, init))
  const modelsDevURL = deps.modelsDevURL ?? MODELS_DEV_URL
  const modelRanchURL = deps.modelRanchURL ?? FUELIX_MODEL_RANCH_URL

  return async ({ targets, timeoutMs, disableModelsDev }) => {
    if (targets.length === 0) return {}
    const [ranchRes, modelsDevRes] = await Promise.all([
      fetchWithTimeout(doFetch, modelRanchURL, "text/markdown, text/plain, */*", timeoutMs),
      disableModelsDev ? Promise.resolve(undefined) : fetchWithTimeout(doFetch, modelsDevURL, "application/json", timeoutMs),
    ])

    let ranchMap: ReadonlyMap<string, FuelixRanchEntry> = new Map()
    if (ranchRes) {
      try {
        ranchMap = parseFuelixModelRanch(await ranchRes.text())
      } catch {
        ranchMap = new Map()
      }
    }

    const extraAliases = new Map<string, readonly string[]>()
    for (const target of targets) {
      const entry = ranchMap.get(target.modelID.toLowerCase())
      if (entry && entry.lookupAliases.length > 0) extraAliases.set(target.modelID, entry.lookupAliases)
    }

    let mdCards: Record<string, ModelCard> = {}
    if (modelsDevRes) {
      try {
        mdCards = extractCardsFromModelsDev(await modelsDevRes.json(), targets, extraAliases)
      } catch {
        mdCards = {}
      }
    }

    const merged: Record<string, ModelCard> = {}
    for (const target of targets) {
      const card = mergeRanchAndModelsDev(ranchMap.get(target.modelID.toLowerCase()), mdCards[target.modelID])
      if (card) merged[target.modelID] = card
    }
    return merged
  }
}
