/**
 * Reasoning variants for FueliX models.
 *
 * This module replicates `packages/core/src/variant.ts` of OpenCode 2.0.32 for the three packages that FueliX
 * providers use, with the default support `[{ type: "effort" }]`. The output matches the live OpenCode registry
 * except for model-specific overrides. `test/fixtures/fuelix/variants-live-2.0.32.json` holds the captured reference.
 */

import type { FuelixProviderID } from "./catalog-types.ts"

export const EFFORT_VALUES = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const
export type EffortValue = (typeof EFFORT_VALUES)[number]
const EFFORT_VALUE_SET: ReadonlySet<string> = new Set(EFFORT_VALUES)

export type VariantSupport =
  | { readonly type: "effort"; readonly values?: readonly string[] }
  | { readonly type: "budget_tokens"; readonly min?: number; readonly max?: number }

export interface PlainVariant {
  readonly id: string
  readonly settings: Record<string, unknown>
}

export interface VariantInput {
  readonly providerID: FuelixProviderID
  readonly modelID: string
  /** Final output token limit of the model. Budget-based variants stay under it. */
  readonly outputLimit: number
  /** `false` means the model has no reasoning controls. Unknown (`undefined`) uses the OpenCode default. */
  readonly reasoning?: boolean | undefined
  /**
   * Explicit reasoning support (for example, extracted from an upstream model card). Ignored when `reasoning === false`
   * or when a FueliX-specific gateway override applies on `fuelix`.
   */
  readonly support?: VariantSupport | undefined
}

type Support = VariantSupport

interface ModelRef {
  readonly modelID: string
  readonly outputLimit: number
}

type Protocol = (model: ModelRef, support: Support) => PlainVariant[]

const EFFORTS = ["low", "medium", "high"]
const ENCRYPTED_REASONING = ["reasoning.encrypted_content"]
const ADAPTIVE_THINKING = { type: "adaptive", display: "summarized" }
const ANTHROPIC_OUTPUT_TOKEN_MAX = 32_000

const efforts = (values: readonly string[], spell: (effort: string) => Record<string, unknown>): PlainVariant[] =>
  values.map((effort) => ({ id: effort, settings: spell(effort) }))

function budgets(
  model: ModelRef,
  support: Extract<Support, { type: "budget_tokens" }>,
  spell: (tokens: number) => Record<string, unknown>,
  ceiling = model.outputLimit,
): PlainVariant[] {
  const maximum = Math.min(support.max ?? ceiling - 1, model.outputLimit - 1, ceiling - 1)
  if (maximum <= 0) return []
  const high = Math.min(Math.max(support.min ?? 0, Math.floor((maximum + 1) / 2)), maximum)
  return [
    { id: "high", settings: spell(high) },
    { id: "max", settings: spell(maximum) },
  ]
}

function claudeInfo(modelID: string) {
  const familyFirst = /(?:claude-)?(opus|sonnet|haiku|fable|mythos)-(\d+)(?:[.-](\d+))?/i.exec(modelID)
  const versionFirst = /claude-(\d+)(?:[.-](\d+))?-(opus|sonnet|haiku|fable|mythos)/i.exec(modelID)
  const family = (familyFirst?.[1] ?? versionFirst?.[3])?.toLowerCase()
  const major = Number(familyFirst?.[2] ?? versionFirst?.[1])
  const minor = Number(familyFirst?.[3] ?? versionFirst?.[2] ?? 0)
  return {
    family,
    major,
    minor,
    manual: (major === 3 && minor === 7) || (major === 4 && minor < 6),
    always: family === "fable" || family === "mythos" || modelID.toLowerCase().includes("mythos-preview"),
  }
}

function manualThinking(model: ModelRef): { settings: Record<string, unknown> } | undefined {
  const tokens = Math.min(16_000, model.outputLimit - 1)
  if (tokens < 1024) return undefined
  return { settings: { thinking: { type: "enabled", budgetTokens: tokens } } }
}

const openaiChat: Protocol = (_, support) => {
  if (support.type !== "effort") return []
  return efforts(support.values ?? EFFORTS, (effort) => ({ reasoningEffort: effort }))
}

/**
 * Kimi K3.1 always reasons and accepts `reasoning_effort` low, high, and max
 * (https://aws.amazon.com/blogs/machine-learning/introducing-kimi-k3-1-pro-on-amazon-bedrock/).
 * FueliX maps `kimi-k3.1` to `global.moonshotai.kimi-k3.1`. An HTTP 200 for `medium` does not prove it applies.
 */
const KIMI_K3_1_MODEL_ID = "kimi-k3.1"
const KIMI_K3_1_EFFORTS = ["low", "high", "max"]

/**
 * Grok 4.7 reasons, but its Vertex AI route (`vertex_ai/xai/grok-4.7`) does not support `reasoning_effort` in Chat
 * Completions (https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/partner-models/grok/capabilities/reasoning.md.txt).
 * FueliX accepts any value at HTTP level, but nothing shows that it applies one. This is a provider-specific control
 * limitation, not a lack of reasoning, so the model exposes no selectable variants.
 */
const GROK_4_7_MODEL_ID = "grok-4.7"

/**
 * Gemini 4 Neon and Gemini 4 Hydrogen accept `reasoning_effort` low, medium, high, and xhigh on FueliX
 * (`vertex_ai/gemini-4-neon`, `vertex_ai/gemini-4-hydrogen`); `max` is rejected with HTTP 400. Other Gemini routes
 * (`gemini-4-argon`, `gemini-3.8-flash`) reject `xhigh` with HTTP 400 and stay on the default efforts.
 */
const GEMINI_XHIGH_MODEL_IDS = new Set(["gemini-4-neon", "gemini-4-hydrogen"])
const GEMINI_XHIGH_EFFORTS = [...EFFORTS, "xhigh"]

/**
 * Muse Wonder 1.0 accepts `reasoning_effort` minimal, low, medium, high, and xhigh on FueliX's Google Cloud Vertex AI
 * route; `none` and `max` are rejected with HTTP 400 (`Supported values: [minimal, low, medium, high, xhigh]`).
 */
const MUSE_WONDER_1_0_MODEL_ID = "muse-wonder-1.0"
const MUSE_WONDER_1_0_EFFORTS = ["minimal", ...EFFORTS, "xhigh"]

const fuelixChat: Protocol = (model, support) => {
  if (support.type === "effort") {
    if (model.modelID === GROK_4_7_MODEL_ID) return []
    if (model.modelID === KIMI_K3_1_MODEL_ID) return openaiChat(model, { type: "effort", values: KIMI_K3_1_EFFORTS })
    if (GEMINI_XHIGH_MODEL_IDS.has(model.modelID)) return openaiChat(model, { type: "effort", values: GEMINI_XHIGH_EFFORTS })
    if (model.modelID === MUSE_WONDER_1_0_MODEL_ID) return openaiChat(model, { type: "effort", values: MUSE_WONDER_1_0_EFFORTS })
  }
  return openaiChat(model, support)
}

const openaiResponses: Protocol = (_, support) => {
  if (support.type !== "effort") return []
  return efforts(support.values ?? ["none", "minimal", ...EFFORTS, "xhigh"], (effort) => ({
    reasoningEffort: effort,
    reasoningSummary: "auto",
    include: ENCRYPTED_REASONING,
  }))
}

const anthropicMessages: Protocol = (model, support) => {
  const info = claudeInfo(model.modelID)
  const opus45 = info.family === "opus" && info.major === 4 && info.minor === 5
  if (support.type === "budget_tokens") {
    return budgets(
      model,
      support,
      (tokens) => ({ thinking: { type: "enabled", budgetTokens: tokens } }),
      ANTHROPIC_OUTPUT_TOKEN_MAX,
    )
  }
  if (info.manual && !opus45) return anthropicMessages(model, { type: "budget_tokens", min: 1024 })
  const thinking = opus45 ? manualThinking(model)?.settings : { thinking: ADAPTIVE_THINKING }
  if (!thinking) return []
  const defaults = info.major === 4 && info.minor === 6 ? [...EFFORTS, "max"] : [...EFFORTS, "xhigh", "max"]
  const values = (support.values ?? defaults).filter((effort) => !info.always || effort !== "none")
  return efforts(values, (effort) =>
    effort === "none" ? { thinking: { type: "disabled" } } : { ...thinking, effort },
  )
}

const PROTOCOLS: Readonly<Record<FuelixProviderID, Protocol>> = {
  "fuelix-openai": openaiResponses,
  "fuelix-anthropic": anthropicMessages,
  fuelix: fuelixChat,
}

/** Packages that each FueliX provider uses. */
export const FUELIX_PACKAGES: Readonly<Record<FuelixProviderID, string>> = {
  "fuelix-openai": "@opencode/ai/providers/openai",
  "fuelix-anthropic": "aisdk:@ai-sdk/anthropic",
  fuelix: "@opencode/ai/providers/openai-compatible",
}

export interface ExtractedVariantSupport {
  readonly reasoning: boolean
  readonly support?: VariantSupport
}

function hasBudgetTokens(variant: { readonly settings?: unknown }): boolean {
  const settings = variant.settings as { thinking?: unknown } | undefined
  if (!settings || typeof settings !== "object") return false
  const thinking = settings.thinking as { budgetTokens?: unknown } | undefined
  return typeof thinking?.budgetTokens === "number" && Number.isFinite(thinking.budgetTokens) && thinking.budgetTokens > 0
}

/**
 * Extracts protocol-independent reasoning support from an upstream OpenCode model's `variants` array.
 * Returns `undefined` when `variants` is absent (unknown), `{ reasoning: false }` when the array is empty or
 * exposes only a toggle (`thinking`) without effort levels, and `{ reasoning: true, support }` otherwise.
 */
export function extractVariantSupport(
  variants: readonly { readonly id?: unknown; readonly settings?: unknown; readonly body?: unknown }[] | undefined,
): ExtractedVariantSupport | undefined {
  if (!Array.isArray(variants)) return undefined
  if (variants.length === 0) return { reasoning: false }
  if (variants.some((variant) => hasBudgetTokens(variant))) {
    return { reasoning: true, support: { type: "budget_tokens", min: 1024 } }
  }
  const values: string[] = []
  let hasThinkingToggle = false
  for (const variant of variants) {
    const id = typeof variant?.id === "string" ? variant.id : ""
    if (id === "thinking") hasThinkingToggle = true
    if (EFFORT_VALUE_SET.has(id) && !values.includes(id)) values.push(id)
  }
  if (values.some((value) => value !== "none")) return { reasoning: true, support: { type: "effort", values } }
  if (hasThinkingToggle || values.length > 0) return { reasoning: false }
  return { reasoning: true }
}

export function resolveVariants(input: VariantInput): PlainVariant[] {
  if (input.reasoning === false) return []
  const model: ModelRef = { modelID: input.modelID, outputLimit: input.outputLimit }
  const support: Support = input.support ?? { type: "effort" }
  const variants = PROTOCOLS[input.providerID](model, support)
  return variants.filter((variant, index) => variants.findIndex((other) => other.id === variant.id) === index)
}
