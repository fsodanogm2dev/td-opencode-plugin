/**
 * Shadow observes once per turn. Enforcement uses only a verified FueliX semantic option, keeps the first
 * applied effort for later requests on the same model, and skips explicit or ambiguous settings.
 */

import { createHash } from "node:crypto"
import { scoreValue } from "../client.ts"
import type { ReasoningBudgetOptions } from "../options.ts"
import { REASONING_QUESTION_ID, reasoningQuestions } from "../questions.ts"
import { MAX_REDACT_CHARS, redactText } from "../redact.ts"
import { BoundedMap, failureFields, JevDeadlineError, latestUserRequest, withDeadline, type JevPointRuntime, type ReasoningTarget } from "../runtime.ts"
import type { JevFailure } from "../types.ts"
import { EFFORTS, emptyOverlay, hasReasoningOverride, record, safeEfforts, supportsReasoningEnforcement, type ReasoningSettings } from "./reasoning-settings.ts"
import { disposeAll, type HookHost, type Registration } from "./safety.ts"
import { splitSkillAttachments, type ContextEvent } from "./skills.ts"

export const MAX_REQUEST_CHARS = 2000
export const MIN_REQUEST_CHARS = 5
const MAX_SESSIONS = 128

/** Variant names by score, lowest first. */
export const VARIANT_LEVELS = EFFORTS

/** Rounds a score to a level from 0 to 3. */
export function levelOf(score: number): number {
  return Math.min(VARIANT_LEVELS.length - 1, Math.max(0, Math.round(score)))
}

/**
 * The variant for `level`. An exact match wins. Otherwise the nearest of `low`, `medium`, `high`, `max` that the model
 * has, the lower one on a tie. `undefined` when the model has none of them or when its variants are unknown.
 */
export function pickVariant(level: number, variants: readonly string[] | undefined): string | undefined {
  if (!variants || variants.length === 0) return undefined
  const available = new Set(variants)
  const target = Math.min(VARIANT_LEVELS.length - 1, Math.max(0, Math.floor(level)))
  let best: string | undefined
  let bestDistance = Number.POSITIVE_INFINITY
  VARIANT_LEVELS.forEach((name, index) => {
    if (!available.has(name)) return
    const distance = Math.abs(index - target)
    if (distance < bestDistance) {
      best = name
      bestDistance = distance
    }
  })
  return best
}

const hasExplicitVariant = (variant: unknown): boolean => typeof variant === "string" && variant !== "" && variant !== "default"

function shadowReasoning(runtime: JevPointRuntime, options: ReasoningBudgetOptions): (event: ContextEvent) => void {
  const sessions = new BoundedMap<string, string>(MAX_SESSIONS)
  return (event) => {
    try {
      if (runtime.disposed || options.mode === "off" || typeof event.sessionID !== "string") return
      if (hasExplicitVariant(event.model?.variant)) return
      const request = latestUserRequest(event.messages)
      if (!request || request.text.trim().length < MIN_REQUEST_CHARS) return
      const previousKey = sessions.get(event.sessionID)
      if (previousKey === request.key) return
      sessions.set(event.sessionID, request.key)

      const sessionID = event.sessionID
      const rawRequest = request.text
      const providerID = event.model?.providerID
      const modelID = event.model?.id
      const model = typeof providerID === "string" && typeof modelID === "string" ? { providerID, id: modelID } : undefined

      const accepted = runtime.tasks.start(async (signal) => {
        // A model that is known to have no variants cannot use a level. No upstream call is made for it.
        const variants = model ? await runtime.modelVariants(model, signal) : undefined
        if (runtime.disposed || (variants !== undefined && variants.length === 0)) return
        // Redact the whole request with the literal key before the cap.
        const secrets = await runtime.secrets()
        if (runtime.disposed || signal.aborted) return
        const text = redactText(rawRequest, { secrets }).slice(0, MAX_REQUEST_CHARS)
        const outcome = await runtime.decide({ state: text, questions: reasoningQuestions(), timeoutMs: options.timeoutMs, signal })
        // A result for an older request is dropped.
        if (runtime.disposed || sessions.get(sessionID) !== request.key) return
        const base = { point: "reasoningBudget", mode: "shadow", sessionID } as const
        if (!outcome.ok) {
          runtime.record({ ...base, applied: false, ...failureFields(outcome.error) })
          return
        }
        const score = scoreValue(outcome.value, REASONING_QUESTION_ID)
        const choice = pickVariant(levelOf(score), variants)
        runtime.record({
          ...base,
          model: outcome.value.model,
          score,
          ...(choice === undefined ? {} : { choice }),
          applied: false,
          cached: outcome.value.cached,
          latencyMs: outcome.value.latencyMs,
          inputChars: text.length,
        })
      })
      // A task that did not start must not mark the request as seen.
      if (!accepted && sessions.get(sessionID) === request.key) {
        if (previousKey === undefined) sessions.delete(sessionID)
        else sessions.set(sessionID, previousKey)
      }
    } catch {
      // Observation must never affect the request.
    }
  }
}

interface EffortChoice {
  readonly choice: string
  readonly settings: ReasoningSettings
  readonly score: number
  readonly classifier: string
  readonly cached: boolean
}

type Attempt = { readonly chosen: EffortChoice } | { readonly failure: JevFailure; readonly reset?: true } | { readonly reset?: true }
interface Flight {
  readonly controller: AbortController
  readonly result: Promise<Attempt>
}
interface SessionEffort {
  readonly model: string
  turn?: { readonly key: string }
  flight?: Flight
  chosen?: EffortChoice
}

function targetAllowsEnforcement(target: ReasoningTarget | undefined, providerID: string, id: string, agent: string): target is ReasoningTarget {
  if (target?.model?.id !== id || target.model.providerID !== providerID || (target.model.modelID !== undefined && target.model.modelID !== id)) return false
  if (target.provider?.id !== providerID || hasReasoningOverride(target.provider.settings) || !emptyOverlay(target.provider.body)) return false
  if (target.agent?.id !== agent) return false
  const request = record(target.agent.request)
  if (!request || !record(request.settings) || !record(request.body) || hasReasoningOverride(request.settings) || !emptyOverlay(request.body)) return false
  if (target.agent.model === undefined) return true
  const model = record(target.agent.model)
  return !!model && typeof model.id === "string" && typeof model.providerID === "string" && (model.variant === undefined || model.variant === "default")
}

function enforceReasoning(runtime: JevPointRuntime, options: ReasoningBudgetOptions): (event: ContextEvent) => Promise<void> {
  const sessions = new BoundedMap<string, SessionEffort>(MAX_SESSIONS, (_, state) => state.flight?.controller.abort())
  const reset = (id: string): void => {
    sessions.get(id)?.flight?.controller.abort()
    sessions.delete(id)
  }
  return async (event) => {
    if (runtime.disposed || !runtime.reasoningTarget || typeof event.sessionID !== "string") return
    const sessionID = event.sessionID
    const start = performance.now()
    const remaining = () => Math.floor(options.timeoutMs - (performance.now() - start))
    const base = { point: "reasoningBudget", mode: "enforce", sessionID } as const
    let state: SessionEffort | undefined
    let flight: Flight | undefined
    try {
      const { providerID, id, variant } = event.model ?? {}
      const agent = event.agent
      if (typeof id !== "string" || !supportsReasoningEnforcement(providerID, id) || typeof agent !== "string" || agent === "" || (variant !== undefined && variant !== "default") || hasReasoningOverride(event.options) || !record(event.options)) {
        reset(sessionID)
        return
      }
      const model = JSON.stringify([providerID, id])
      state = sessions.get(sessionID)
      if (model !== state?.model) {
        reset(sessionID)
        state = { model }
        sessions.set(sessionID, state)
      }
      const current = state
      const request = latestUserRequest(event.messages)
      const turn = createHash("sha256").update(JSON.stringify([agent, request?.key, request?.text])).digest("hex")
      if (current.turn?.key !== turn) {
        current.flight?.controller.abort()
        delete current.flight
        current.turn = { key: turn }
      }
      const turnIdentity = current.turn
      const prompt = request && splitSkillAttachments(request.textParts)?.text
      if (!current.chosen && (!prompt || prompt.trim().length < MIN_REQUEST_CHARS || prompt.length > MAX_REDACT_CHARS)) return
      if (remaining() <= 0) {
        reset(sessionID)
        runtime.record({ ...base, applied: false, errorCode: "timeout" })
        return
      }

      if (!current.flight) {
        const controller = new AbortController()
        const signal = controller.signal
        const decide = async (): Promise<Attempt> => {
          const target = await runtime.reasoningTarget!({ providerID, id }, agent, signal)
          if (signal.aborted || runtime.disposed) return {}
          if (!targetAllowsEnforcement(target, providerID, id, agent)) return { reset: true }
          const variants = safeEfforts(target.model)
          if (variants.size < 2) return { reset: true } // A toggle or a solitary setting is not an effort scale.
          if (current.chosen) return variants.has(current.chosen.choice) ? { chosen: current.chosen } : { reset: true }
          const secrets = await runtime.secrets()
          if (signal.aborted || runtime.disposed) return {}
          if (secrets.length === 0) return { failure: { code: "no-key" } }
          const text = redactText(prompt!, { secrets }).slice(0, MAX_REQUEST_CHARS)
          const timeoutMs = remaining()
          if (timeoutMs <= 0) return { failure: { code: "timeout" } }
          const result = await runtime.decide({ state: text, questions: reasoningQuestions(), timeoutMs, signal })
          if (!result.ok) return { failure: result.error }
          const answer = result.value.answers[REASONING_QUESTION_ID]
          if (answer?.type !== "score" || !Number.isFinite(answer.score) || answer.score < 0 || answer.score > 3) return { failure: { code: "invalid-response" } }
          const level = levelOf(answer.score)
          if (providerID === "fuelix-anthropic" && level === 0) return {} // Do not turn on adaptive thinking for a trivial turn.
          const choice = pickVariant(level, [...variants.keys()])
          if (choice === undefined) return {}
          const settings = variants.get(choice)
          return settings ? { chosen: { choice, settings, score: answer.score, classifier: result.value.model, cached: result.value.cached } } : {}
        }
        const result = withDeadline(decide, remaining(), signal)
          .catch((error: unknown): Attempt => ({ failure: { code: error instanceof JevDeadlineError ? error.code : remaining() <= 0 ? "timeout" : "network" }, reset: true }))
          .finally(() => controller.abort())
        current.flight = { controller, result }
      }
      flight = current.flight
      const result = await flight.result
      if (runtime.disposed || sessions.get(sessionID) !== current || current.turn !== turnIdentity) return
      const fail = (failure: JevFailure, clear: boolean): void => {
        if (current.flight !== flight) return
        if (clear) reset(sessionID)
        runtime.record({ ...base, applied: false, ...failureFields(failure) })
      }
      if (remaining() <= 0) return fail({ code: "timeout" }, true)
      if ("failure" in result) {
        return fail(result.failure, result.reset === true)
      }
      if ("reset" in result) return reset(sessionID)
      if (!("chosen" in result)) return
      const original = record(event.options)
      const latest = latestUserRequest(event.messages)
      if (latest?.key !== request?.key || latest?.text !== request?.text) return
      if (!original || hasReasoningOverride(original) || (event.model?.variant !== undefined && event.model.variant !== "default") || event.model?.id !== id || event.model.providerID !== providerID || event.agent !== agent) return reset(sessionID)
      const { chosen } = result
      const next = { ...original, ...structuredClone(chosen.settings) }
      if (remaining() <= 0) return fail({ code: "timeout" }, true)
      event.options = next
      if (!current.chosen) {
        current.chosen = chosen
        runtime.record({ ...base, model: chosen.classifier, score: chosen.score, choice: chosen.choice, cached: chosen.cached, applied: true, latencyMs: Math.round(performance.now() - start) })
      }
    } catch {
      // Keep the request and session selection unchanged on unexpected shapes or failed writes.
    } finally {
      if (state && state.flight === flight) delete state.flight
    }
  }
}

export function createReasoningHandler(runtime: JevPointRuntime, options: ReasoningBudgetOptions): (event: ContextEvent) => void | Promise<void> {
  if (options.mode === "off") return () => undefined
  return options.mode === "enforce" ? enforceReasoning(runtime, options) : shadowReasoning(runtime, options)
}

export async function registerReasoning(
  ctx: { readonly session: HookHost },
  runtime: JevPointRuntime,
  options: ReasoningBudgetOptions,
): Promise<Registration[]> {
  const registrations: Registration[] = []
  try {
    registrations.push(await ctx.session.hook("context", createReasoningHandler(runtime, options)))
  } catch (error) {
    await disposeAll(registrations)
    throw error
  }
  return registrations
}
