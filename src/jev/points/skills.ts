/**
 * Skill selection for the primary agent loop. Shadow observes once per user turn without waiting. Enforcement
 * waits for a complete decision within one deadline and removes only entries in OpenCode's skill catalogue.
 *
 * Neither mode edits history, tools, model options, or any other instruction source. `session.context` does not
 * run for titles or compaction.
 *
 * The advertised catalog is `<available_skills><skill><id>..</id><name>..</name><description>..</description></skill>`
 * in the system text. One `noul` question per skill asks whether the request needs it.
 * The client bounds each call to `MAX_QUESTIONS`. Shadow skips catalogs larger than `MAX_SKILLS`, rather than
 * estimating savings from only part of the list. Enforcement supports up to `MAX_ENFORCED_SKILLS` entries.
 *
 * Selection: skills that the request names (`@skill-id`) count as selected. The others need a probability of at
 * least `SKILL_RELEVANCE_THRESHOLD`, at most `maxSkills` of them. Telemetry carries the SHA-256 name (`skillHash`) of
 * each selected skill and counts, never request text or raw IDs.
 *
 * The state of each call is `{ request, skills: [{ id, description }] }` for one chunk. Redaction covers the
 * whole request and every description, including the literal active key, before any cap.
 */

import { createHash } from "node:crypto"
import { hashName } from "../artifacts.ts"
import { DEFAULT_MAX_CONCURRENT } from "../client.ts"
import type { SkillPruningOptions } from "../options.ts"
import { MAX_QUESTIONS, skillQuestion, skillQuestionId } from "../questions.ts"
import { MAX_REDACT_CHARS, redactText } from "../redact.ts"
import { BoundedMap, failureFields, JevDeadlineError, latestUserRequest, withDeadline, type JevPointRuntime } from "../runtime.ts"
import type { JevFailure, JevQuestions } from "../types.ts"
import { disposeAll, type HookHost, type Registration } from "./safety.ts"
import { decodeSkillText, MAX_BLOCK_CHARS, MAX_SKILLS, SKILL_ID, skillNamesIn, writableSkillCatalog, type AdvertisedSkill } from "./skill-catalog.ts"

export { MAX_SKILLS, type AdvertisedSkill } from "./skill-catalog.ts"

/** A skill is relevant when its probability reaches this value. */
export const SKILL_RELEVANCE_THRESHOLD = 0.5
/** Enforcement accepts up to 256 entries: at most 16 calls of 16 questions, four in flight. */
export const MAX_ENFORCED_SKILLS = 16 * MAX_QUESTIONS
export const MAX_REQUEST_CHARS = 2000
/** Characters of a description that reach TypeSafe. Redaction runs on the whole description first. */
export const MAX_DESCRIPTION_CHARS = 240
const MAX_SESSIONS = 128
const MAX_SELECTION_ROWS = 8

function tagText(body: string, tag: string): string | undefined {
  const open = body.indexOf(`<${tag}>`)
  if (open < 0) return undefined
  const start = open + tag.length + 2
  const end = body.indexOf(`</${tag}>`, start)
  return end < 0 ? undefined : decodeSkillText(body.slice(start, end)).trim()
}

/** Parses the advertised skills out of system text. Returns the skills and the length of the whole block. */
export function parseAdvertisedSkills(system: string): { readonly skills: AdvertisedSkill[]; readonly blockChars: number; readonly oversized: boolean } {
  const open = system.indexOf("<available_skills>")
  if (open < 0) return { skills: [], blockChars: 0, oversized: false }
  const closeAt = system.indexOf("</available_skills>", open)
  const end = closeAt < 0 ? system.length : closeAt + "</available_skills>".length
  const block = system.slice(open, Math.min(end, open + MAX_BLOCK_CHARS))
  const skills: AdvertisedSkill[] = []
  const seen = new Set<string>()
  let cursor = 0
  let entries = 0
  while (entries < MAX_SKILLS) {
    const start = block.indexOf("<skill>", cursor)
    if (start < 0) break
    const end = block.indexOf("</skill>", start)
    if (end < 0) break
    entries++
    const element = block.slice(start, end + "</skill>".length)
    cursor = end + "</skill>".length
    const id = tagText(element, "id") ?? tagText(element, "name")
    if (!id || !SKILL_ID.test(id) || seen.has(id)) continue
    seen.add(id)
    // Never slice the raw text: a cut could leave the prefix of a long secret, which no pattern recognizes.
    const description = tagText(element, "description") ?? ""
    skills.push({ id, description, chars: element.length })
  }
  const oversized = end - open > MAX_BLOCK_CHARS || (entries === MAX_SKILLS && block.indexOf("<skill>", cursor) >= 0)
  return { skills, blockChars: block.length, oversized }
}

/** Redacts the whole description (with the literal secrets), then collapses whitespace and caps it. */
export function describeSkill(description: string, secrets: readonly string[]): string {
  return redactText(description, { secrets }).replace(/\s+/g, " ").trim().slice(0, MAX_DESCRIPTION_CHARS)
}

/** Redacts the whole request first, then caps it. */
export function redactedRequest(request: string, secrets: readonly string[]): string {
  return redactText(request, { secrets }).slice(0, MAX_REQUEST_CHARS)
}

const MENTION_CHARS = /[A-Za-z0-9._:-]/

/** Advertised IDs that the request names as `@skill-id`. Only advertised IDs count. */
export function mentionedSkills(request: string, skills: readonly AdvertisedSkill[]): Set<string> {
  const known = new Set(skills.map((skill) => skill.id))
  const found = new Set<string>()
  for (let at = request.indexOf("@"); at >= 0 && found.size < known.size; at = request.indexOf("@", at + 1)) {
    if (at > 0 && /[A-Za-z0-9]/.test(request[at - 1] as string)) continue
    let end = at + 1
    while (end < request.length && end - at <= 65 && MENTION_CHARS.test(request[end] as string)) end++
    let candidate = request.slice(at + 1, end)
    while (candidate !== "" && !known.has(candidate)) candidate = candidate.slice(0, -1)
    if (candidate !== "") found.add(candidate)
  }
  return found
}

export interface SkillScore {
  readonly id: string
  readonly probability: number
}

/** Chooses the selected IDs in catalog order: every named skill plus the top relevant ones, at most `maxSkills`. */
export function selectSkills(skills: readonly AdvertisedSkill[], scores: readonly SkillScore[], forced: ReadonlySet<string>, maxSkills: number): string[] {
  const relevant = scores
    .filter((score) => !forced.has(score.id) && score.probability >= SKILL_RELEVANCE_THRESHOLD)
    .sort((a, b) => b.probability - a.probability)
    .slice(0, maxSkills)
    .map((score) => score.id)
  const selected = new Set([...forced, ...relevant])
  return skills.map((skill) => skill.id).filter((id) => selected.has(id))
}

export interface ContextEvent {
  readonly sessionID: string
  readonly agent?: unknown
  readonly model?: { readonly providerID?: unknown; readonly id?: unknown; readonly variant?: unknown }
  readonly system?: unknown
  readonly messages?: unknown
  options?: unknown
}

export function systemText(system: unknown): string {
  if (!Array.isArray(system)) return typeof system === "string" ? system : ""
  return system.map((part) => (typeof part === "string" ? part : typeof (part as { text?: unknown } | null)?.text === "string" ? (part as { text: string }).text : "")).join("\n")
}

interface SessionState {
  key: string
  previous?: string
}

type Selection = { scores: SkillScore[]; model?: string; cached: boolean; latencyMs: number }
type Classification = { failure: JevFailure } | Selection

class ChunkFailure extends Error {
  constructor(readonly failure: JevFailure) {
    super(failure.code)
  }
}

async function classifySkills(
  runtime: JevPointRuntime,
  request: string,
  skills: readonly AdvertisedSkill[],
  signal: AbortSignal,
  timeout: () => number,
  requireKey = false,
): Promise<Classification> {
  const secrets = await runtime.secrets()
  if (runtime.disposed || signal.aborted) return { failure: { code: "aborted" } }
  // If key resolution failed, a later resolution in decide() cannot remove a literal key truncated here.
  if (requireKey && secrets.length === 0) return { failure: { code: "no-key" } }
  const text = redactedRequest(request, secrets)
  const catalog = skills.map((skill) => ({ id: skill.id, description: describeSkill(skill.description, secrets) }))
  const classifyChunk = async (from: number): Promise<Selection> => {
    if (runtime.disposed || signal.aborted) throw new ChunkFailure({ code: "aborted" })
    const timeoutMs = timeout()
    if (timeoutMs <= 0) throw new ChunkFailure({ code: "timeout" })
    const chunk = catalog.slice(from, from + MAX_QUESTIONS)
    const questions: JevQuestions = Object.fromEntries(chunk.map((skill, offset) => [skillQuestionId(from + offset), skillQuestion(skill.id)]))
    const outcome = await runtime.decide({ state: { request: text, skills: chunk }, questions, timeoutMs, signal })
    if (!outcome.ok) throw new ChunkFailure(outcome.error)
    const scores: SkillScore[] = []
    for (const [offset, skill] of chunk.entries()) {
      const answer = outcome.value.answers[skillQuestionId(from + offset)]
      if (answer?.type !== "noul" || !Number.isFinite(answer.noul) || answer.noul < 0 || answer.noul > 1) throw new ChunkFailure({ code: "invalid-response" })
      scores.push({ id: skill.id, probability: answer.noul })
    }
    return { scores, model: outcome.value.model, cached: outcome.value.cached, latencyMs: outcome.value.latencyMs }
  }

  const result: Selection = { scores: [], cached: true, latencyMs: 0 }
  // A large catalog needs several round trips. Reuse the client's concurrency ceiling; the deadline is shared.
  const width = requireKey && skills.length > MAX_SKILLS ? DEFAULT_MAX_CONCURRENT : 1
  const offsets = Array.from({ length: Math.ceil(catalog.length / MAX_QUESTIONS) }, (_, index) => index * MAX_QUESTIONS)
  try {
    for (let from = 0; from < offsets.length; from += width) {
      // Reject the whole wave on any failure. The enforcement handler then cancels its unfinished calls.
      const results = await Promise.all(offsets.slice(from, from + width).map(classifyChunk))
      for (const chunk of results) {
        result.scores.push(...chunk.scores)
        if (chunk.model !== undefined) result.model = chunk.model
        result.cached &&= chunk.cached
        result.latencyMs += chunk.latencyMs
      }
    }
  } catch (error) {
    if (error instanceof ChunkFailure) return { failure: error.failure }
    throw error
  }
  return result
}

function shadowSkills(runtime: JevPointRuntime, options: SkillPruningOptions): (event: ContextEvent) => void {
  const sessions = new BoundedMap<string, SessionState>(MAX_SESSIONS)
  return (event) => {
    try {
      if (runtime.disposed || typeof event.sessionID !== "string") return
      const request = latestUserRequest(event.messages)
      if (!request) return
      const state = sessions.get(event.sessionID)
      if (state?.key === request.key) return
      const base = { point: "skillPruning", mode: "shadow", sessionID: event.sessionID } as const
      const { skills, blockChars, oversized } = parseAdvertisedSkills(systemText(event.system))
      if (oversized) {
        runtime.record({ ...base, applied: false, errorCode: "catalog-too-large" })
        return
      }
      // A small catalog needs no selection.
      if (skills.length <= options.maxSkills) return
      if (request.text.length > MAX_REDACT_CHARS) {
        runtime.record({ ...base, applied: false, errorCode: "payload-too-large" })
        return
      }

      const sessionID = event.sessionID
      const rawRequest = request.text
      const forced = mentionedSkills(rawRequest, skills)
      const previous = state?.previous
      const next: SessionState = { key: request.key, ...(previous === undefined ? {} : { previous }) }
      sessions.set(sessionID, next)
      const isLatest = (): boolean => sessions.get(sessionID)?.key === request.key

      const accepted = runtime.tasks.start(async (signal) => {
        const result = await classifySkills(runtime, rawRequest, skills, signal, () => options.timeoutMs)
        // A result for an older request must not change the session or be reported as current.
        if (runtime.disposed || signal.aborted || !isLatest()) return
        if ("failure" in result) {
          runtime.record({ ...base, applied: false, ...failureFields(result.failure) })
          return
        }
        const { scores, model, cached, latencyMs } = result
        const selected = selectSkills(skills, scores, forced, options.maxSkills)
        const signature = createHash("sha256").update(selected.join("\u0000")).digest("hex")
        const current = sessions.get(sessionID)
        const changed = current?.previous !== undefined && current.previous !== signature
        if (current && current.key === request.key) current.previous = signature
        const chosen = new Set(selected)
        const keptChars = blockChars - skills.filter((skill) => !chosen.has(skill.id)).reduce((sum, skill) => sum + skill.chars, 0)
        runtime.record({
          ...base,
          ...(model === undefined ? {} : { model }),
          score: selected.length,
          applied: false,
          cached,
          latencyMs,
          inputChars: blockChars,
          outputChars: keptChars,
          estimatedSavedTokens: Math.round((blockChars - keptChars) / 4),
          skillSetChanged: changed,
        })
        const probabilityOf = new Map(scores.map((score) => [score.id, score.probability]))
        for (const id of selected.slice(0, MAX_SELECTION_ROWS)) {
          const probability = probabilityOf.get(id)
          runtime.record({ ...base, skillHash: hashName(id), applied: false, ...(probability === undefined ? {} : { probability }) })
        }
      })
      // A task that did not start must not mark the request as seen.
      if (!accepted && sessions.get(sessionID) === next) {
        if (state) sessions.set(sessionID, state)
        else sessions.delete(sessionID)
      }
    } catch {
      // Observation must never affect the request.
    }
  }
}

/** OpenCode delivers an explicit skill attachment as its own `<skill_content name="…">` text part. */
export function splitSkillAttachments(parts: readonly string[]): { text: string; attached: Set<string> } | undefined {
  const attached = new Set<string>()
  const text: string[] = []
  for (const part of parts) {
    if (!part.startsWith("<skill_content")) {
      text.push(part)
      continue
    }
    const name = /^<skill_content name="([^"\r\n]+)">\r?\n/.exec(part)?.[1]
    if (!name || !part.trimEnd().endsWith("</skill_content>")) return undefined
    attached.add(decodeSkillText(name).toLowerCase())
  }
  return { text: text.join("\n"), attached }
}

function enforceSkills(runtime: JevPointRuntime, options: SkillPruningOptions): (event: ContextEvent) => Promise<void> {
  const pending = new BoundedMap<string, AbortController>(MAX_SESSIONS, (_, controller) => controller.abort())
  return async (event) => {
    const start = performance.now()
    const remaining = (): number => Math.floor(options.timeoutMs - (performance.now() - start))
    const controller = new AbortController()
    let id: string | undefined
    const active = (): boolean => id !== undefined && !controller.signal.aborted && !runtime.disposed && pending.get(id) === controller
    try {
      if (runtime.disposed || typeof event.sessionID !== "string") return
      id = event.sessionID
      pending.get(id)?.abort()
      pending.set(id, controller)
      const request = latestUserRequest(event.messages)
      if (!request) return
      const catalog = writableSkillCatalog(event.system, MAX_ENFORCED_SKILLS)
      if (catalog === "too-large") {
        runtime.record({ point: "skillPruning", mode: "enforce", sessionID: id, applied: false, errorCode: "catalog-too-large" })
        return
      }
      if (!catalog || catalog.skills.length <= options.maxSkills) return
      const prompt = splitSkillAttachments(request.textParts)
      const base = { point: "skillPruning", mode: "enforce", sessionID: id, inputChars: catalog.blockChars } as const
      const fail = (error: JevFailure) => runtime.record({ ...base, applied: false, ...failureFields(error) })
      if (!prompt || prompt.text.trim() === "") return
      if (prompt.text.length > MAX_REDACT_CHARS) return fail({ code: "payload-too-large" })
      const forced = new Set([...mentionedSkills(prompt.text, catalog.skills), ...skillNamesIn(prompt.text, catalog.skills, prompt.attached)])
      if (remaining() <= 0) return fail({ code: "timeout" })
      const result = await withDeadline(
        () => classifySkills(runtime, prompt.text, catalog.skills, controller.signal, remaining, true),
        remaining(),
        controller.signal,
      ).catch((error: unknown): Classification => ({ failure: { code: error instanceof JevDeadlineError ? error.code : remaining() <= 0 ? "timeout" : "network" } }))
      if (!active()) return
      if (remaining() <= 0) return fail({ code: "timeout" })
      if ("failure" in result) return fail(result.failure)
      const current = latestUserRequest(event.messages)
      if (current?.key !== request.key || current.text !== request.text) return

      const selected = new Set(selectSkills(catalog.skills, result.scores, forced, options.maxSkills))
      if (remaining() <= 0) return fail({ code: "timeout" })
      const removed = catalog.replace(event.system, selected)
      if (removed === undefined) return fail({ code: "catalog-replaced" })
      runtime.record({
        ...base,
        ...(result.model === undefined ? {} : { model: result.model }),
        cached: result.cached,
        latencyMs: Math.round(performance.now() - start),
        score: selected.size,
        applied: removed > 0,
        outputChars: catalog.blockChars - removed,
        ...(removed > 0 ? { estimatedSavedTokens: Math.round(removed / 4) } : {}),
      })
    } catch {
      // An unexpected shape or mutation failure leaves the original request unchanged.
    } finally {
      if (id !== undefined && pending.get(id) === controller) pending.delete(id)
      controller.abort()
    }
  }
}

export function createSkillsHandler(runtime: JevPointRuntime, options: SkillPruningOptions): (event: ContextEvent) => void | Promise<void> {
  if (options.mode === "off") return () => undefined
  return options.mode === "enforce" ? enforceSkills(runtime, options) : shadowSkills(runtime, options)
}

export async function registerSkills(
  ctx: { readonly session: HookHost },
  runtime: JevPointRuntime,
  options: SkillPruningOptions,
): Promise<Registration[]> {
  const registrations: Registration[] = []
  try {
    registrations.push(await ctx.session.hook("context", createSkillsHandler(runtime, options)))
  } catch (error) {
    await disposeAll(registrations)
    throw error
  }
  return registrations
}
