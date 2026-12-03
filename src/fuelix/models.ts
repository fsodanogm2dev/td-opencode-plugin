import type { Model, Plugin, Provider } from "@opencode/plugin"
import type { Catalog, CatalogEntry, FuelixProviderID } from "./catalog-types.ts"
import {
  candidateModelIDs,
  cleanDisplayName,
  mergeRankedCards,
  preferredUpstreamProviders,
  providerAuthorityRank,
  sanitizeModelCard,
  upstreamIndexKeys,
  type ModelCard,
  type ModelCardCostTier,
} from "./model-cards.ts"
import { titleFamily } from "./rules.ts"
import { extractVariantSupport, FUELIX_PACKAGES, resolveVariants } from "./variants.ts"

type ProviderEditor = Parameters<Parameters<Plugin.Context["provider"]["transform"]>[0]>[0]
export type UpstreamEditor = Pick<ProviderEditor, "get"> & Partial<Pick<ProviderEditor, "list">>

export const FUELIX_INTEGRATION_ID = "fuelix"
export const DEFAULT_LIMIT = { context: 200_000, output: 32_000 } as const

/** Plain shape of a provider. `toProviderInfo` is the only place that casts to the branded OpenCode type. */
interface PlainProviderInfo {
  id: string
  integrationID: string
  name: string
  activation: Provider.Info["activation"]
  package: string
  settings: Record<string, unknown>
}

interface PlainModelInfo {
  id: string
  modelID: string
  providerID: string
  name: string
  capabilities: { tools: boolean; input: string[]; output: string[]; temperature?: boolean }
  variants: { id: string; settings: Record<string, unknown> }[]
  time: { released: number }
  cost: { tier?: { type: "context"; size: number }; input: number; output: number; cache: { read: number; write: number } }[]
  status: "alpha" | "beta" | "deprecated" | "active"
  enabled: boolean
  /** Set only on the title model of a provider. See `TITLE_MODELS`. */
  family?: string
  limit: { context: number; input?: number; output: number }
  compatibility?: { reasoningField?: string }
}

// Single boundary: OpenCode types are branded, so plain objects need one cast.
const toProviderInfo = (plain: PlainProviderInfo): Provider.Info => plain as unknown as Provider.Info
const toModelInfo = (plain: PlainModelInfo): Model.Info => plain as unknown as Model.Info

const PROVIDER_NAMES: Readonly<Record<FuelixProviderID, string>> = {
  "fuelix-openai": "FuelIX (OpenAI Responses)",
  "fuelix-anthropic": "FuelIX (Anthropic Messages)",
  fuelix: "FuelIX",
}

/**
 * Builds provider info without a key: no `apiKey`, no `headers`, no `body`.
 * `baseURL` is the gateway origin without `/v1` and without a trailing slash.
 */
export function buildProviderInfo(
  providerID: FuelixProviderID,
  baseURL: string,
  activation: Provider.Info["activation"],
): Provider.Info {
  const settings: Record<string, unknown> =
    providerID === "fuelix" ? { baseURL, provider: "fuelix" } : { baseURL: `${baseURL}/v1` }
  return toProviderInfo({
    id: providerID,
    integrationID: FUELIX_INTEGRATION_ID,
    name: PROVIDER_NAMES[providerID],
    activation,
    package: FUELIX_PACKAGES[providerID],
    settings,
  })
}

export type IncompleteField = "cost" | "limit" | "capabilities" | "variants" | "name" | "time"

/** Fields required for a model card to be considered functionally complete in OpenCode. */
export const CORE_INCOMPLETE_FIELDS: ReadonlySet<IncompleteField> = new Set(["cost", "limit", "capabilities", "variants"])

export interface BuiltModel {
  readonly info: Model.Info
  /** Metadata fields that the catalog does not provide. They hold defaults. */
  readonly incomplete: IncompleteField[]
}

export function buildModelInfo(providerID: FuelixProviderID, modelID: string, entry: CatalogEntry | undefined): BuiltModel {
  const incomplete: IncompleteField[] = []

  const cost: PlainModelInfo["cost"] = []
  if (entry?.cost) {
    cost.push({
      input: entry.cost.input,
      output: entry.cost.output,
      cache: { read: entry.cost.cacheRead, write: entry.cost.cacheWrite },
    })
    for (const tier of entry.costTiers ?? []) {
      cost.push({
        tier: { type: "context", size: tier.contextOver },
        input: tier.input,
        output: tier.output,
        cache: { read: tier.cacheRead, write: tier.cacheWrite },
      })
    }
  } else {
    incomplete.push("cost")
  }

  let limit: PlainModelInfo["limit"]
  if (entry?.limit) {
    limit = { context: entry.limit.context, output: entry.limit.output }
    if (entry.limit.input !== undefined) limit.input = entry.limit.input
  } else {
    limit = { ...DEFAULT_LIMIT }
    incomplete.push("limit")
  }

  if (!entry) incomplete.push("capabilities", "variants", "name", "time")

  const status = entry?.status ?? "active"
  const family = titleFamily(providerID, modelID, status)

  return {
    info: toModelInfo({
      id: modelID,
      modelID,
      providerID,
      name: entry?.name ?? modelID,
      capabilities: {
        tools: entry?.tools ?? true,
        input: [...(entry?.input ?? ["text"])],
        output: [...(entry?.output ?? ["text"])],
      },
      variants: resolveVariants({ providerID, modelID, outputLimit: limit.output, reasoning: entry?.reasoning }),
      time: { released: 0 },
      cost,
      status,
      enabled: true,
      ...(family ? { family } : {}),
      limit,
    }),
    incomplete,
  }
}

/** Primary built-in OpenCode provider that holds upstream metadata for a FueliX model ID, when the family is known. */
export function upstreamProviderID(providerID: FuelixProviderID, modelID: string): string | undefined {
  return preferredUpstreamProviders(providerID, modelID)[0]
}

interface IndexedUpstream {
  readonly providerID: string
  readonly modelID: string
  readonly matchTier: number
  readonly model: Model.Info
}

/** Pre-indexed view of all non-FueliX providers in `editor.list()`, built once per provider transform. */
export interface UpstreamIndex {
  readonly byKey: ReadonlyMap<string, readonly IndexedUpstream[]>
}

export function createUpstreamIndex(editor: UpstreamEditor): UpstreamIndex | undefined {
  if (typeof editor.list !== "function") return undefined
  const byKey = new Map<string, IndexedUpstream[]>()
  for (const record of editor.list()) {
    const pid = String(record.provider.id)
    if (pid.startsWith("fuelix")) continue
    for (const [key, model] of record.models) {
      const canonical = typeof (model as { canonical?: unknown }).canonical === "string"
        ? (model as { canonical?: string }).canonical
        : undefined
      const keys = upstreamIndexKeys(pid, key, canonical)
      const modelID = typeof model.modelID === "string" && model.modelID !== key ? model.modelID : undefined
      const allKeys = modelID ? [...keys, ...upstreamIndexKeys(pid, modelID)] : keys
      const seen = new Set<string>()
      for (const entry of allKeys) {
        if (seen.has(entry.key)) continue
        seen.add(entry.key)
        const item: IndexedUpstream = { providerID: pid, modelID: key, matchTier: entry.tier, model }
        const list = byKey.get(entry.key)
        if (list) list.push(item)
        else byKey.set(entry.key, [item])
      }
    }
  }
  return { byKey }
}

function upstreamModelToCard(upstream: Model.Info): ModelCard | undefined {
  const raw = upstream as unknown as {
    name?: unknown
    cost?: unknown
    limit?: unknown
    capabilities?: unknown
    variants?: readonly { id?: unknown; settings?: unknown; body?: unknown }[]
    time?: { released?: unknown }
    compatibility?: { reasoningField?: unknown }
  }
  const reasoning = extractVariantSupport(raw.variants)
  const cost = Array.isArray(raw.cost)
    ? (raw.cost as { tier?: { type: "context"; size: number }; input: number; output: number; cache: { read: number; write: number } }[]).map(
        (item): ModelCardCostTier => ({
          ...(item.tier ? { tier: { type: item.tier.type, size: item.tier.size } } : {}),
          input: item.input,
          output: item.output,
          cache: { read: item.cache.read, write: item.cache.write },
        }),
      )
    : undefined

  return sanitizeModelCard({
    ...(typeof raw.name === "string" && raw.name.trim() !== "" ? { name: cleanDisplayName(raw.name) } : {}),
    ...(raw.limit ? { limit: raw.limit } : {}),
    ...(cost && cost.length > 0 ? { cost } : {}),
    ...(raw.capabilities ? { capabilities: raw.capabilities } : {}),
    ...(reasoning ? { reasoning: reasoning.reasoning, ...(reasoning.support ? { variantSupport: reasoning.support } : {}) } : {}),
    ...(typeof raw.time?.released === "number" && raw.time.released > 0 ? { released: raw.time.released } : {}),
    ...(typeof raw.compatibility?.reasoningField === "string" && raw.compatibility.reasoningField !== ""
      ? { compatibility: { reasoningField: raw.compatibility.reasoningField } }
      : {}),
  })
}

function hasSaneLimit(limit: ModelCard["limit"]): boolean {
  return limit !== undefined && limit.context > 0 && limit.output > 0 && limit.output < limit.context
}

function lookupUpstreamCard(
  editor: UpstreamEditor,
  providerID: FuelixProviderID,
  modelID: string,
  index?: UpstreamIndex,
): ModelCard | undefined {
  const queries = candidateModelIDs(modelID)
  const preferred = preferredUpstreamProviders(providerID, modelID)

  const resolvedIndex = index ?? createUpstreamIndex(editor)
  if (resolvedIndex) {
    for (const query of queries) {
      const hits = resolvedIndex.byKey.get(query)
      if (!hits || hits.length === 0) continue
      const ranked = hits
        .map((hit) => {
          const card = upstreamModelToCard(hit.model)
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
        .sort((a, b) => a.score - b.score || a.providerID.localeCompare(b.providerID) || a.modelID.localeCompare(b.modelID))
      const merged = mergeRankedCards(ranked)
      if (merged) return merged
    }
    return undefined
  }

  // Fallback for minimal editors that implement only `get` without `list`.
  for (const query of queries) {
    for (const pid of preferred) {
      const record = editor.get(pid)
      if (!record) continue
      const direct = record.models.get(query) ?? (query === modelID.toLowerCase() ? record.models.get(modelID) : undefined)
      if (direct) return upstreamModelToCard(direct)
      for (const [key, candidate] of record.models) {
        if (key.toLowerCase() === query) return upstreamModelToCard(candidate)
      }
    }
  }
  return undefined
}

/**
 * Applies missing fields from a `ModelCard` onto `info` in place. Only fields listed in `incomplete` change.
 * Returns the fields that were filled.
 */
export function applyModelCard(
  providerID: FuelixProviderID,
  modelID: string,
  info: Model.Info,
  incomplete: readonly IncompleteField[],
  card: ModelCard | undefined,
): IncompleteField[] {
  if (!card || incomplete.length === 0) return []
  const filled: IncompleteField[] = []
  const hadReasoning = info.variants.length > 0
  const model = info as unknown as PlainModelInfo

  if (incomplete.includes("cost") && card.cost && card.cost.length > 0) {
    model.cost = card.cost.map((item) => ({
      ...(item.tier ? { tier: { type: item.tier.type, size: item.tier.size } } : {}),
      input: item.input,
      output: item.output,
      cache: { read: item.cache.read, write: item.cache.write },
    }))
    filled.push("cost")
  }
  if (incomplete.includes("limit") && card.limit) {
    model.limit = {
      context: card.limit.context,
      output: card.limit.output,
      ...(card.limit.input !== undefined ? { input: card.limit.input } : {}),
    }
    filled.push("limit")
  }
  if (incomplete.includes("capabilities") && card.capabilities) {
    model.capabilities = {
      tools: card.capabilities.tools ?? model.capabilities.tools,
      input: [...(card.capabilities.input ?? model.capabilities.input)],
      output: [...(card.capabilities.output ?? model.capabilities.output)],
      ...(card.capabilities.temperature !== undefined
        ? { temperature: card.capabilities.temperature }
        : model.capabilities.temperature !== undefined
          ? { temperature: model.capabilities.temperature }
          : {}),
    }
    filled.push("capabilities")
  }
  // Resolve variants AFTER `limit` is updated so budget-based variants see the final output limit.
  if (incomplete.includes("variants") && card.reasoning !== undefined) {
    model.variants = resolveVariants({
      providerID,
      modelID,
      outputLimit: model.limit.output,
      reasoning: card.reasoning,
      support: card.variantSupport,
    })
    filled.push("variants")
  } else if (filled.includes("limit") && hadReasoning) {
    // Partial catalog entry that lacked only `limit`: recompute budget-based variants for the new output limit.
    model.variants = resolveVariants({ providerID, modelID, outputLimit: model.limit.output })
  }
  if (incomplete.includes("name") && card.name) {
    model.name = card.name
    filled.push("name")
  }
  if (incomplete.includes("time") && card.released !== undefined && card.released > 0) {
    model.time = { released: card.released }
    filled.push("time")
  }
  if (
    providerID === "fuelix" &&
    !model.compatibility &&
    card.compatibility?.reasoningField &&
    (incomplete.includes("variants") || incomplete.includes("capabilities"))
  ) {
    model.compatibility = { reasoningField: card.compatibility.reasoningField }
  }
  return filled
}

/**
 * Copies missing model-card fields (cost, limit, capabilities, reasoning variants, display name, release time)
 * from OpenCode's inactive built-in providers. Searches across all non-FueliX providers in `editor.list()`, ranked
 * by provider authority, with FueliX suffix and prefix normalization.
 *
 * Only fields in `incomplete` change. Returns the fields that it filled.
 *
 * This function changes `info` in place and must run before `editor.add`. It must not call `editor.models.update`:
 * OpenCode rewrites the package of every updated model (`AISDKNative.rewrite`), and that would replace
 * `aisdk:@ai-sdk/anthropic` with the native Anthropic package, which sends `x-api-key`.
 */
export function enrichFromUpstream(
  editor: UpstreamEditor,
  providerID: FuelixProviderID,
  modelID: string,
  info: Model.Info,
  incomplete: readonly IncompleteField[],
  index?: UpstreamIndex,
): IncompleteField[] {
  if (incomplete.length === 0) return []
  const card = lookupUpstreamCard(editor, providerID, modelID, index)
  return applyModelCard(providerID, modelID, info, incomplete, card)
}

function catalogEntryToCard(entry: CatalogEntry): ModelCard | undefined {
  const cost: ModelCardCostTier[] = []
  if (entry.cost) {
    cost.push({
      input: entry.cost.input,
      output: entry.cost.output,
      cache: { read: entry.cost.cacheRead, write: entry.cost.cacheWrite },
    })
    for (const tier of entry.costTiers ?? []) {
      cost.push({
        tier: { type: "context", size: tier.contextOver },
        input: tier.input,
        output: tier.output,
        cache: { read: tier.cacheRead, write: tier.cacheWrite },
      })
    }
  }
  return sanitizeModelCard({
    ...(entry.limit ? { limit: entry.limit } : {}),
    ...(cost.length > 0 ? { cost } : {}),
    capabilities: {
      ...(entry.tools !== undefined ? { tools: entry.tools } : {}),
      ...(entry.input ? { input: entry.input } : {}),
      ...(entry.output ? { output: entry.output } : {}),
    },
    ...(entry.reasoning !== undefined ? { reasoning: entry.reasoning } : {}),
  })
}

/**
 * Last-resort in-process fallback for FueliX regional/deployment aliases (for example `gemma-4-saif-ca`) whose
 * stripped base ID exists in the curated catalog, when OpenCode's upstream registry has no entry.
 */
export function enrichFromCatalogSibling(
  catalog: Catalog,
  providerID: FuelixProviderID,
  modelID: string,
  info: Model.Info,
  incomplete: readonly IncompleteField[],
): IncompleteField[] {
  if (incomplete.length === 0) return []
  const candidates = candidateModelIDs(modelID).slice(1)
  for (const candidate of candidates) {
    const entry = Object.hasOwn(catalog.models, candidate) ? catalog.models[candidate] : undefined
    if (!entry) continue
    return applyModelCard(providerID, modelID, info, incomplete, catalogEntryToCard(entry))
  }
  return []
}
