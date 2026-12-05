import { describe, expect, test } from "bun:test"
import { createReasoningHandler, levelOf, pickVariant } from "../../../src/jev/points/reasoning.ts"
import { hasReasoningOverride, safeEfforts } from "../../../src/jev/points/reasoning-settings.ts"
import { createTaskTracker, JevDeadlineError, type JevDecideRequest, type JevPointRuntime, type ModelListEntry, type ModelRef, type ReasoningTarget } from "../../../src/jev/runtime.ts"
import type { ReasoningBudgetOptions } from "../../../src/jev/options.ts"
import type { JevTelemetryEvent } from "../../../src/jev/telemetry.ts"
import type { JevOutcome } from "../../../src/jev/types.ts"

const options = (extra: Partial<ReasoningBudgetOptions> = {}): ReasoningBudgetOptions => ({ mode: "shadow", timeoutMs: 800, ...extra })

const scored = (score: number): JevOutcome => ({
  ok: true,
  value: { model: "jev-1.14.0", requestedModel: "jev-1.14.0", answers: { reasoning_depth: { type: "score", score } }, cached: false, latencyMs: 3 },
})

function fakeRuntime(input: { decide?: (r: JevDecideRequest) => JevOutcome | Promise<JevOutcome>; variants?: readonly string[] | undefined; secrets?: string[]; taskLimit?: number } = {}) {
  const requests: JevDecideRequest[] = []
  const records: JevTelemetryEvent[] = []
  const variantCalls: unknown[] = []
  const state = { disposed: false }
  const runtime: JevPointRuntime = {
    log: { debug() {}, info() {}, warn() {}, error() {} },
    now: () => 0,
    get disposed() {
      return state.disposed
    },
    async decide(request) {
      requests.push(request)
      return (input.decide ?? (() => scored(2)))(request)
    },
    secrets: async () => input.secrets ?? [],
    record: (event) => void records.push(event),
    writeLog: async () => {
      throw new Error("unused")
    },
    modelVariants: async (model) => {
      variantCalls.push(model)
      return "variants" in input ? input.variants : ["low", "medium", "high"]
    },
    tasks: createTaskTracker(input.taskLimit ?? 4),
  }
  return { runtime, requests, records, variantCalls, state }
}

const settle = async (runtime: JevPointRuntime) => {
  for (let i = 0; i < 100 && runtime.tasks.size > 0; i++) await Bun.sleep(2)
}

const contextEvent = (text: string, extra: Record<string, unknown> = {}, id: string | null = "msg_1") => ({
  sessionID: "ses_1",
  model: { providerID: "fuelix-anthropic", id: "claude", ...extra },
  system: [{ type: "text", text: "system" }],
  messages: [{ ...(id === null ? {} : { id }), role: "user", content: [{ type: "text", text }] }],
})

const enforce = (timeoutMs = 800) => options({ mode: "enforce", timeoutMs })
const eventFor = (text = "Fix the retry", id = "msg_1", model = { providerID: "fuelix", id: "gemini-4-neon", variant: "default" }) => ({
  ...contextEvent(text, {}, id), model, agent: "build", options: { maxTokens: 400 } as Record<string, unknown>,
})
const fakeKey = "ts-fixture-not-real-abcdef"
const variants = ["low", "medium", "high"].map((id) => ({ id, settings: { reasoningEffort: id } }))
const adaptive = ["low", "medium", "high"].map((id) => ({ id, settings: { effort: id, thinking: { type: "adaptive", display: "summarized" } } }))
const validTarget = (model: ModelRef, agent: string): ReasoningTarget => ({
  model: { ...model, variants: model.providerID === "fuelix-anthropic" ? adaptive : variants },
  agent: { id: agent, request: { settings: {}, body: {} } },
  provider: { id: model.providerID },
})
const targetFor = (result: ReturnType<typeof fakeRuntime>): JevPointRuntime => {
  result.runtime.reasoningTarget = async (model, agent) => validTarget(model, agent)
  return result.runtime
}

describe("variant choice", () => {
  test("rounds scores into four levels", () => {
    expect([-1, 0, 0.4, 0.6, 1.5, 2.4, 3, 9].map(levelOf)).toEqual([0, 0, 0, 1, 2, 2, 3, 3])
  })

  test("takes the exact variant", () => {
    expect(pickVariant(0, ["low", "medium", "high", "max"])).toBe("low")
    expect(pickVariant(3, ["low", "medium", "high", "max"])).toBe("max")
  })

  test("takes the nearest supported variant, the lower one on a tie", () => {
    expect(pickVariant(3, ["low", "medium", "high"])).toBe("high")
    expect(pickVariant(0, ["medium", "high"])).toBe("medium")
    expect(pickVariant(1, ["low", "high"])).toBe("low")
    expect(pickVariant(2, ["low", "max"])).toBe("max")
  })

  test("returns nothing without a supported variant", () => {
    expect(pickVariant(1, undefined)).toBeUndefined()
    expect(pickVariant(1, [])).toBeUndefined()
    expect(pickVariant(1, ["minimal", "xhigh"])).toBeUndefined()
  })
})

describe("reasoning handler (shadow)", () => {
  test("scores the request, picks a real variant, and records", async () => {
    const { runtime, requests, records, variantCalls } = fakeRuntime({ decide: () => scored(3) })
    createReasoningHandler(runtime, options())(contextEvent("design a distributed lock service"))
    await settle(runtime)
    expect(requests[0]!.state).toBe("design a distributed lock service")
    expect(Object.keys(requests[0]!.questions)).toEqual(["reasoning_depth"])
    expect(variantCalls).toEqual([{ providerID: "fuelix-anthropic", id: "claude" }])
    expect(records).toEqual([
      {
        point: "reasoningBudget",
        mode: "shadow",
        sessionID: "ses_1",
        model: "jev-1.14.0",
        score: 3,
        choice: "high",
        applied: false,
        cached: false,
        latencyMs: 3,
        inputChars: "design a distributed lock service".length,
      },
    ])
  })

  test("records the score without a choice when the variants are unknown", async () => {
    const { runtime, records } = fakeRuntime({ variants: undefined })
    createReasoningHandler(runtime, options())(contextEvent("do something moderately hard"))
    await settle(runtime)
    expect(records[0]!.score).toBe(2)
    expect("choice" in records[0]!).toBe(false)
  })

  test("a model known to have no variants makes no upstream call", async () => {
    const { runtime, requests, records } = fakeRuntime({ variants: [] })
    createReasoningHandler(runtime, options())(contextEvent("do something moderately hard"))
    await settle(runtime)
    expect(requests).toEqual([])
    expect(records).toEqual([])
  })

  test("an explicit variant is skipped, the default one is not", async () => {
    const { runtime, requests } = fakeRuntime()
    const handler = createReasoningHandler(runtime, options())
    handler(contextEvent("do something moderately hard", { variant: "high" }, "a"))
    await settle(runtime)
    expect(requests).toEqual([])
    handler(contextEvent("do something moderately hard", { variant: "default" }, "b"))
    await settle(runtime)
    expect(requests.length).toBe(1)
  })

  test("skips short requests, off mode, and a missing user message", async () => {
    const { runtime, requests } = fakeRuntime()
    createReasoningHandler(runtime, options())(contextEvent("hi"))
    createReasoningHandler(runtime, options({ mode: "off" }))(contextEvent("a long enough request"))
    createReasoningHandler(runtime, options())({ ...contextEvent("a long enough request"), messages: [] })
    await settle(runtime)
    expect(requests).toEqual([])
  })

  test("evaluates once per latest user message, and again for a new one", async () => {
    const { runtime, requests } = fakeRuntime()
    const handler = createReasoningHandler(runtime, options())
    const event = contextEvent("a long enough request")
    handler(event)
    handler(event)
    handler(event)
    await settle(runtime)
    expect(requests.length).toBe(1)
    handler(contextEvent("another long request", {}, "msg_2"))
    await settle(runtime)
    expect(requests.length).toBe(2)
  })

  test("never edits the event", async () => {
    const { runtime } = fakeRuntime()
    const event = contextEvent("a long enough request")
    const before = JSON.stringify(event)
    createReasoningHandler(runtime, options())(event)
    await settle(runtime)
    expect(JSON.stringify(event)).toBe(before)
  })

  test("bounds the request text", async () => {
    const { runtime, requests } = fakeRuntime()
    createReasoningHandler(runtime, options())(contextEvent("x".repeat(10_000)))
    await settle(runtime)
    expect((requests[0]!.state as string).length).toBe(2000)
  })

  test("an opaque active key that crosses the 2000 character cap is redacted before the cap", async () => {
    const key = "ts-opaque-key-0123456789abcdefghijklmnop"
    const text = `${"a ".repeat(992)}${key} tail`
    const { runtime, requests } = fakeRuntime({ secrets: [key] })
    createReasoningHandler(runtime, options())(contextEvent(text))
    await settle(runtime)
    const sent = requests[0]!.state as string
    expect(sent).toContain("[REDACTED]")
    expect(sent).not.toContain("ts-opaque")
    expect(sent.length).toBeLessThanOrEqual(2000)
  })

  test("a quoted assignment that straddles the cap is redacted whole", async () => {
    const text = `${"a ".repeat(985)} password = "correct horse battery staple extra words" done`
    const { runtime, requests } = fakeRuntime()
    createReasoningHandler(runtime, options())(contextEvent(text))
    await settle(runtime)
    expect(requests[0]!.state as string).not.toContain("correct")
    expect(requests[0]!.state as string).not.toContain("horse")
  })

  test("a task that capacity rejects does not mark the request as seen", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const { runtime, requests } = fakeRuntime({
      taskLimit: 1,
      decide: async () => {
        await gate
        return scored(1)
      },
    })
    const handler = createReasoningHandler(runtime, options())
    handler({ ...contextEvent("a long enough request", {}, "m1"), sessionID: "a" })
    handler({ ...contextEvent("a long enough request", {}, "m1"), sessionID: "b" })
    await Bun.sleep(3)
    expect(requests.length).toBe(1)
    release()
    await settle(runtime)
    handler({ ...contextEvent("a long enough request", {}, "m1"), sessionID: "b" })
    await settle(runtime)
    expect(requests.length).toBe(2)
  })

  test("a result for an older request is dropped", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    let first = true
    const { runtime, records } = fakeRuntime({
      decide: async () => {
        const wait = first
        first = false
        if (wait) await gate
        return scored(1)
      },
    })
    const handler = createReasoningHandler(runtime, options())
    handler(contextEvent("old long request", {}, "m1"))
    await Bun.sleep(3)
    handler(contextEvent("new long request", {}, "m2"))
    await Bun.sleep(3)
    release()
    await settle(runtime)
    expect(records.length).toBe(1)
    expect(records[0]!.inputChars).toBe("new long request".length)
  })

  test("a failure records the error code only", async () => {
    const { runtime, records } = fakeRuntime({ decide: () => ({ ok: false, error: { code: "http-error", status: 500 } }) })
    createReasoningHandler(runtime, options())(contextEvent("a long enough request"))
    await settle(runtime)
    expect(records).toEqual([{ point: "reasoningBudget", mode: "shadow", sessionID: "ses_1", applied: false, errorCode: "http-error", status: 500 }])
  })

  test("returns before the call finishes and records nothing after dispose", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const { runtime, records, state } = fakeRuntime({
      decide: async () => {
        await gate
        return scored(1)
      },
    })
    createReasoningHandler(runtime, options())(contextEvent("a long enough request"))
    await Bun.sleep(2)
    expect(runtime.tasks.size).toBe(1)
    state.disposed = true
    release()
    await settle(runtime)
    expect(records).toEqual([])
  })
})

describe("reasoning handler (enforce)", () => {
  test("joins concurrent hooks and keeps effort for tool continuations and later turns without resolving a new key", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const fake = fakeRuntime({ secrets: [fakeKey], decide: async () => { await gate; return scored(1) } })
    const runtime = targetFor(fake)
    let keyReads = 0
    runtime.secrets = async () => ++keyReads === 1 ? [fakeKey] : []
    const handler = createReasoningHandler(runtime, enforce())
    const a = eventFor()
    const b = eventFor()
    const pending = Promise.all([handler(a), handler(b)])
    release()
    await pending
    const prompt = eventFor()
    const continuation = { ...prompt, messages: [...prompt.messages, { role: "tool", content: [{ type: "text", text: "finished" }] }] }
    await handler(continuation)
    const next = eventFor("A later, unrelated turn", "msg_2")
    await handler(next)
    expect([a, b, continuation, next].map((e) => e.options)).toEqual(Array.from({ length: 4 }, () => ({ maxTokens: 400, reasoningEffort: "medium" })))
    expect(keyReads).toBe(1)
    expect(fake.requests).toHaveLength(1)
    expect(fake.records).toHaveLength(1)
    expect(fake.records[0]).toMatchObject({ choice: "medium", mode: "enforce", applied: true })
    expect(fake.records[0]!.estimatedSavedTokens).toBeUndefined()
  })

  test("drops stale decisions, redacts the active key, and excludes attached skill content", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const fake = fakeRuntime({ secrets: [fakeKey], decide: async (request) => {
      if (request.state === "Previous request") { await gate; return scored(0) }
      return scored(2)
    } })
    const handler = createReasoningHandler(targetFor(fake), enforce())
    const old = eventFor("Previous request")
    const current = eventFor(`New request with ${fakeKey}`, "msg_2")
    current.messages[0]!.content.unshift({ type: "text", text: '<skill_content name="fixture">\nPrivate fixture instruction\n</skill_content>' })
    const waiting = handler(old)
    await Bun.sleep(5)
    await handler(current)
    await waiting
    release()
    expect(fake.requests[0]!.signal?.aborted).toBe(true)
    expect(fake.requests.at(-1)?.state).toBe("New request with [REDACTED]")
    expect(old.options.reasoningEffort).toBeUndefined()
    expect(current.options.reasoningEffort).toBe("high")
    expect(fake.records).toHaveLength(1)
  })

  test("resets after explicit selections or model changes; existing options win", async () => {
    let score = 1
    const fake = fakeRuntime({ secrets: [fakeKey], decide: () => scored(score) })
    const handler = createReasoningHandler(targetFor(fake), enforce())
    const first = eventFor()
    await handler(first)
    const explicit = eventFor("Keep high", "msg_2", { ...first.model, variant: "high" })
    await handler(explicit)
    expect(explicit.options).toEqual({ maxTokens: 400 })
    score = 0
    const back = eventFor("Re-evaluate the default", "msg_3")
    await handler(back)
    expect(back.options.reasoningEffort).toBe("low")
    score = 2
    const other = eventFor("Different model", "msg_4", { ...first.model, id: "gemini-4-hydrogen" })
    await handler(other)
    expect(other.options.reasoningEffort).toBe("high")
    const existing = eventFor("Respect an earlier override", "msg_5", other.model)
    existing.options.reasoning_effort = "low"
    await handler(existing)
    expect(existing.options).toEqual({ maxTokens: 400, reasoning_effort: "low" })
    expect(fake.requests).toHaveLength(3)
  })

  test.each(["missing target", "wrong agent", "missing agent request", "ambiguous agent variant", "provider override"])("clears sticky effort on %s", async (kind) => {
    let score = 1
    let unsafe = false
    const fake = fakeRuntime({ secrets: [fakeKey], decide: () => scored(score) })
    const runtime = targetFor(fake)
    runtime.reasoningTarget = async (model, agent) => {
      const target = validTarget(model, agent)
      if (!unsafe) return target
      if (kind === "wrong agent") return { ...target, agent: { ...target.agent, id: "another-agent" } }
      if (kind === "missing agent request") return { ...target, agent: { ...target.agent, request: undefined } }
      if (kind === "ambiguous agent variant") return { ...target, agent: { ...target.agent, model: { ...model, variant: null } } }
      if (kind === "provider override") return { ...target, provider: { ...target.provider, settings: { reasoningMode: "manual", reasoningContext: {} } } }
      return undefined
    }
    const handler = createReasoningHandler(runtime, enforce())
    const first = eventFor()
    await handler(first)
    expect(first.options.reasoningEffort).toBe("medium")
    unsafe = true
    const skipped = eventFor("Metadata is not trustworthy", "msg_2")
    await handler(skipped)
    expect(skipped.options).toEqual({ maxTokens: 400 })
    unsafe = false
    score = 2
    const next = eventFor("A new decision is required", "msg_3")
    await handler(next)
    expect(next.options.reasoningEffort).toBe("high")
    expect(fake.requests).toHaveLength(2)
  })

  test("preserves explicit model, agent and hook reasoning options", async () => {
    for (const fields of [{ reasoningMode: "manual" }, { reasoningContext: {} }, { reasoning_effort: "low" }, { thinkingBudget: 512 }, { maxReasoningTokens: 700 }, { output_config: {} }]) {
      expect(hasReasoningOverride(fields)).toBe(true)
      for (const origin of ["model", "agent", "provider", "hook"]) {
        const fake = fakeRuntime({ secrets: [fakeKey] })
        const runtime = targetFor(fake)
        runtime.reasoningTarget = async (model, agent) => {
          const target = validTarget(model, agent)
          if (origin === "model") return { ...target, model: { ...target.model, settings: fields } }
          if (origin === "agent") return { ...target, agent: { ...target.agent, request: { settings: fields, body: {} } } }
          if (origin === "provider") return { ...target, provider: { ...target.provider, settings: fields } }
          return target
        }
        const event = eventFor()
        if (origin === "hook") Object.assign(event.options, fields)
        const before = { ...event.options }
        await createReasoningHandler(runtime, enforce())(event)
        expect(event.options).toEqual(before)
        expect(fake.requests).toEqual([])
      }
    }
  })

  test("adaptive Anthropic skips trivial effort only before a successful selection", async () => {
    let score = 0
    const fake = fakeRuntime({ secrets: [fakeKey], decide: () => scored(score) })
    const handler = createReasoningHandler(targetFor(fake), enforce())
    const model = { providerID: "fuelix-anthropic", id: "claude-sonnet-4-6", variant: "default" }
    const trivial = eventFor("Trivial fixture turn", "msg_1", model)
    await handler(trivial)
    expect(trivial.options).toEqual({ maxTokens: 400 })
    expect(fake.records).toEqual([])
    score = 2
    const meaningful = eventFor("Meaningful fixture turn", "msg_2", model)
    await handler(meaningful)
    score = 0
    const later = eventFor("Another trivial fixture turn", "msg_3", model)
    await handler(later)
    expect(meaningful.options).toEqual({ maxTokens: 400, effort: "high", thinking: { type: "adaptive", display: "summarized" } })
    expect(later.options).toEqual(meaningful.options)
    expect(fake.requests).toHaveLength(2)
  })

  test("a timed-out unresolved key is not sent or applied; the next request can decide", async () => {
    const fake = fakeRuntime({ secrets: [fakeKey] })
    const runtime = targetFor(fake)
    let blocked = true
    runtime.secrets = () => blocked ? new Promise(() => undefined) : Promise.resolve([fakeKey])
    const handler = createReasoningHandler(runtime, enforce(100))
    const first = eventFor()
    await handler(first)
    expect(fake.requests).toHaveLength(0)
    expect(fake.records[0]).toMatchObject({ mode: "enforce", errorCode: "timeout", applied: false })
    expect(first.options.reasoningEffort).toBeUndefined()
    blocked = false
    await handler(first)
    expect(first.options.reasoningEffort).toBe("high")
  })

  test("a metadata timeout is not a network error even before the outer deadline", async () => {
    const fake = fakeRuntime({ secrets: [fakeKey] })
    const runtime = targetFor(fake)
    runtime.reasoningTarget = async () => { throw new JevDeadlineError("timeout") }
    const event = eventFor()
    await createReasoningHandler(runtime, enforce())(event)
    expect(event.options).toEqual({ maxTokens: 400 })
    expect(fake.records[0]).toMatchObject({ mode: "enforce", applied: false, errorCode: "timeout" })
    expect(fake.requests).toEqual([])
  })

  test("a classifier result that arrives after the deadline never applies or locks", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    let first = true
    const fake = fakeRuntime({ secrets: [fakeKey], decide: async () => {
      if (!first) return scored(2)
      first = false
      await gate
      return scored(0)
    } })
    const handler = createReasoningHandler(targetFor(fake), enforce(100))
    const late = eventFor()
    await handler(late)
    expect(fake.requests[0]?.signal?.aborted).toBe(true)
    expect(fake.records[0]).toMatchObject({ mode: "enforce", applied: false, errorCode: "timeout" })
    release()
    const next = eventFor("Use a fresh classification", "msg_2")
    await handler(next)
    expect(late.options).toEqual({ maxTokens: 400 })
    expect(next.options.reasoningEffort).toBe("high")
    expect(fake.requests).toHaveLength(2)
  })

  test("disposal prevents late application", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const fake = fakeRuntime({ secrets: [fakeKey], decide: async () => { await gate; return scored(2) } })
    const event = eventFor()
    const pending = createReasoningHandler(targetFor(fake), enforce())(event)
    await Bun.sleep(5)
    fake.state.disposed = true
    release()
    await pending
    expect(event.options.reasoningEffort).toBeUndefined()
    expect(fake.records).toEqual([])
  })

  test("rejects unsupported providers, ambiguous models, manual budgets and unsafe variant fields", () => {
    const sample: ModelListEntry = { id: "gemini-4-neon", providerID: "fuelix", variants }
    expect([...safeEfforts(sample).keys()]).toEqual(["low", "medium", "high"])
    for (const target of [
      { ...sample, providerID: "other" },
      { ...sample, id: "grok-4.7" },
      { ...sample, id: "gemini-2.5-flash-lite" },
      { ...sample, id: "claude-sonnet-4-6" },
      { ...sample, id: "mistral-large" },
      { ...sample, providerID: "fuelix-openai", id: "gpt-5-chat" },
      { ...sample, providerID: "fuelix-openai", id: "gpt-5-chat-2025-08-07" },
      { ...sample, providerID: "fuelix-openai", id: "gpt-5.2-chat-2025-12-11" },
      { ...sample, settings: { reasoningEffort: "low" } },
      { ...sample, variants: [...variants, variants[0]!] },
      { ...sample, variants: [{ ...variants[0]!, headers: { "x-fixture": "test" } }] },
      { ...sample, variants: [{ ...variants[0]!, body: { reasoning_effort: "high" } }] },
      { ...sample, variants: [{ id: "low", settings: { reasoningEffort: "low", maxTokens: 25, transport: "http" } }] },
      { ...sample, providerID: "fuelix-anthropic", variants: [{ id: "high", settings: { effort: "high", thinking: { type: "enabled", budgetTokens: 2000 } } }] },
    ]) expect(safeEfforts(target).size).toBe(0)
  })
})
