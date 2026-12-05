import type { ModelListEntry } from "../runtime.ts"

export const EFFORTS = ["low", "medium", "high", "max"] as const
type Effort = (typeof EFFORTS)[number]
export type ReasoningSettings = { readonly reasoningEffort: Effort } | { readonly effort: Effort; readonly thinking: { readonly type: "adaptive"; readonly display: "summarized" } }

export const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && [null, Object.prototype].includes(Object.getPrototypeOf(value)) ? value as Record<string, unknown> : undefined

const keysWithin = (value: Record<string, unknown>, allowed: readonly string[]): boolean => Object.keys(value).every((key) => allowed.includes(key))
export const emptyOverlay = (value: unknown): boolean => value === undefined || Object.keys(record(value) ?? { unknown: true }).length === 0
// These exact Gemini routes have recorded low/medium/high support in fuelix/variants.ts.
const GEMINI_EFFORT_MODELS = new Set(["gemini-4-neon", "gemini-4-hydrogen"])
export function supportsReasoningEnforcement(provider: unknown, model: string): provider is "fuelix" | "fuelix-openai" | "fuelix-anthropic" {
  if (/^gpt-5(?:\.2)?-chat/i.test(model)) return false
  if (provider === "fuelix") return GEMINI_EFFORT_MODELS.has(model)
  return provider === "fuelix-openai" || provider === "fuelix-anthropic"
}

const REASONING_KEYS = new Set(["effort", "budgettokens", "outputconfig", "provideroptions", "body", "native", "enablereasoning", "enablethinking", "maxreasoningtokens", "maxthinkingtokens"])

/** Unknown setting containers and overlays are ambiguous; explicit reasoning options always take precedence. */
export function hasReasoningOverride(value: unknown): boolean {
  if (value === undefined) return false
  const fields = record(value)
  return !fields || Object.keys(fields).some((key) => {
    const normal = key.toLowerCase().replace(/[-_]/g, "")
    return normal.startsWith("reasoning") || normal.startsWith("thinking") || REASONING_KEYS.has(normal)
  })
}

/** Select only semantic effort settings observed on isolated OpenCode wires. Never copy response or transport controls. */
export function safeEfforts(model: ModelListEntry): Map<string, ReasoningSettings> {
  const out = new Map<string, ReasoningSettings>()
  if (!supportsReasoningEnforcement(model.providerID, model.id) || hasReasoningOverride(model.settings) || !emptyOverlay(model.body) || !Array.isArray(model.variants)) return out
  const seen = new Set<string>()
  for (const variant of model.variants) {
    if (!record(variant)) return new Map()
    const level = variant.id as Effort
    if (!EFFORTS.includes(level)) continue
    if (seen.has(level)) return new Map() // An ambiguous variant ID cannot be resolved safely.
    seen.add(level)
    if (!emptyOverlay(variant.body) || !emptyOverlay(variant.headers)) continue
    const settings = record(variant.settings)
    if (!settings) continue
    if (model.providerID === "fuelix-anthropic") {
      const thinking = record(settings.thinking)
      if (!keysWithin(settings, ["thinking", "effort"]) || settings.effort !== level || !thinking || !keysWithin(thinking, ["type", "display"])) continue
      // Manual budgets depend on the output ceiling and are deliberately unsupported.
      if (thinking.type === "adaptive" && thinking.display === "summarized") out.set(level, { effort: level, thinking: { type: thinking.type, display: thinking.display } })
      continue
    }
    if (settings.reasoningEffort !== level) continue
    if (model.providerID === "fuelix-openai") {
      // The canonical Responses variant also describes summary/encrypted output. Verify that shape but leave both defaults alone.
      if (!keysWithin(settings, ["reasoningEffort", "reasoningSummary", "include"])) continue
      if (settings.reasoningSummary !== undefined && settings.reasoningSummary !== "auto") continue
      const include = settings.include
      if (include !== undefined && !(Array.isArray(include) && include.length === 1 && include[0] === "reasoning.encrypted_content")) continue
    } else if (!keysWithin(settings, ["reasoningEffort"])) continue
    out.set(level, { reasoningEffort: level })
  }
  return out
}
