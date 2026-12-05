import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FAKE_KEY, listModels, startMockFuelix, type MockFuelix } from "./fuelix-helpers.ts"
import { pluginEntry, repoRoot, startIsolatedServer, waitFor, type IsolatedServer } from "./harness.ts"
import { chatStream, FAKE_JEV_KEY, readTelemetry, startMockJev, type MockJev } from "./jev-helpers.ts"
import { runPromptFlow } from "./session-flow.ts"

const cases = [
  { providerID: "fuelix", id: "gemini-4-neon", path: "/chat/completions" },
  { providerID: "fuelix-openai", id: "gpt-5-nano", path: "/responses" },
  { providerID: "fuelix-anthropic", id: "claude-sonnet-4-6", path: "/messages" },
] as const
const chat = cases[0]
const openai = cases[1]
const manual = { providerID: "fuelix-anthropic", id: "claude-haiku-4-5", path: "/messages" }
const excluded = ["gpt-5-chat", "gpt-5.2-chat"].map((id) => ({ ...openai, id }))
const models = [...cases, manual, ...excluded]
let server: IsolatedServer
let control: IsolatedServer
let gateway: MockFuelix
let jev: MockJev
let probeRoot: string

const startServer = async (enableJev: boolean, providerOverride = false) => {
  const instance = await startIsolatedServer({
    config: {
      permissions: [{ action: "shell", resource: "*", effect: "allow" }],
      plugins: [{ package: probeRoot }, pluginEntry({
        fuelix: { baseURL: gateway.url, keychainService: false, refreshMinutes: 0 },
        ...(enableJev ? { jev: { enabled: true, baseURL: jev.url, keychainService: false, points: { safetyPreCheck: { mode: "off" }, testCompression: { mode: "off" }, reasoningBudget: { mode: "enforce" } } } } : {}),
      }), ...(providerOverride ? [{ package: join(probeRoot, "provider-override") }] : [])],
    },
    env: { FUELIX_API_KEY: FAKE_KEY, TYPESAFE_API_KEY: FAKE_JEV_KEY, TD_OPENCODE_ALLOW_CUSTOM_JEV_URL: "1" },
  })
  await waitFor(async () => {
    const { models: registered } = await listModels(instance)
    return models.every((model) => registered.some((entry) => entry.id === model.id && entry.providerID === model.providerID)) && gateway.requests.some((r) => r.path === "/v1/models") || undefined
  }, 60_000, "FueliX fixture models")
  await Bun.sleep(1500)
  return instance
}

beforeAll(async () => {
  const fixture = (file: string) => readFile(join(repoRoot(), "test", "fixtures", "fuelix-wire", file), "utf8")
  const responses = await fixture("fuelix-openai-gpt-5-nano-1.sse")
  const anthropic = await fixture("fuelix-anthropic-claude-haiku-4-5-1.sse")
  gateway = startMockFuelix({
    models: models.map(({ id }) => id),
    handler: (request) => {
      const headers = { "content-type": "text/event-stream" }
      if (request.path.endsWith("/responses")) return new Response(responses, { headers })
      if (request.path.endsWith("/messages")) return new Response(anthropic, { headers })
      if (request.path.endsWith("/chat/completions")) {
        const messages: Array<{ role: string; content: unknown }> = request.body.messages
        const tool = messages.some(({ role, content }) => role === "user" && JSON.stringify(content).includes("jev-reasoning-tool-loop")) && !messages.some(({ role }) => role === "tool")
        return chatStream(String(request.body.model), tool ? { tool: { name: "shell", args: { command: "pwd" } } } : { text: "ok" }, gateway.requests.length)
      }
    },
  })
  jev = startMockJev({ answer: ({ request }) => ({ type: "score", score: request.stateText.includes("higher") ? 2 : request.stateText.includes("trivial") ? 0 : 1 }) })
  probeRoot = await mkdtemp(join(tmpdir(), "jev-reason-wire-"))
  await writeFile(join(probeRoot, "index.ts"), `export default {id:"jev-probe", async setup(ctx) {
    await ctx.agent.transform(editor => editor.update("jev-reasoning-override", agent => { agent.request.settings={reasoningEffort:"high"}; }));
    await ctx.session.hook("context", event => {
      if (event.messages.some(message=>message.role==="user" && JSON.stringify(message.content).includes("jev-earlier-reasoning-hook"))) event.options.reasoningEffort="high";
    })
  }}`)
  await mkdir(join(probeRoot, "provider-override"))
  await writeFile(join(probeRoot, "provider-override", "index.ts"), `export default {id:"jev-provider-override", async setup(ctx) {
    await ctx.provider.transform(editor => editor.update("fuelix-openai", provider => {
      provider.settings={...provider.settings,reasoningMode:"manual",reasoningContext:{},reasoningEffort:"low"};
    }));
  }}`)
  const [withJev, withoutJev] = await Promise.all([startServer(true), startServer(false)])
  server = withJev
  control = withoutJev
}, 120_000)

afterAll(async () => {
  await server?.stop()
  await control?.stop()
  gateway?.stop()
  jev?.stop()
  if (probeRoot) await rm(probeRoot, { recursive: true, force: true })
})

const primary = (model: { readonly id: string; readonly path: string; readonly variant?: string }, from: number) => gateway.requests.slice(from)
  .filter((r) => r.path.endsWith(model.path) && r.body?.model === model.id && r.body?.tools?.length)

const effort = (provider: string, body: any) => provider === "fuelix" ? body?.reasoning_effort
  : provider === "fuelix-openai" ? body?.reasoning?.effort : body?.output_config?.effort

async function create(model: { providerID: string; id: string; variant?: string }, agent?: string, on = server): Promise<string> {
  const { providerID, id, variant } = model
  const created = await on.api<{ data: { id: string } }>("POST", "/api/session", { location: { directory: on.dirs.project }, model: { providerID, id, ...(variant ? { variant } : {}) }, ...(agent ? { agent } : {}) })
  expect(created.status).toBe(200)
  return created.json.data.id
}

async function prompt(session: string, text: string, on = server): Promise<void> {
  expect((await on.api("POST", `/api/session/${session}/prompt`, { text })).status).toBe(200)
  await on.api("POST", `/api/experimental/session/${session}/wait`)
}

test("enforces registry settings on all three isolated wires and keeps the same effort after tool calls and later turns", async () => {
  const before = gateway.requests.length
  await prompt(await create(openai, undefined, control), "Use higher effort in the control fixture.", control)
  const controlBody = primary(openai, before)[0]?.body
  expect(effort(openai.providerID, controlBody)).toBe("medium")
  expect(controlBody?.store).toBe(false)
  expect(controlBody?.include).toContain("reasoning.encrypted_content")
  const feed = await server.subscribe()
  for (const model of cases) {
    const from = gateway.requests.length
    const classified = jev.requests.length
    const initial = model === chat ? "Run jev-reasoning-tool-loop." : model === openai ? "Use higher effort on this Responses fixture." : "Test adaptive thinking."
    const flow = await runPromptFlow({ server, feed, model: { providerID: model.providerID, id: model.id }, prompts: [initial, "Test different reasoning on the second prompt."] })
    expect(flow.failures).toEqual([])
    const calls = primary(model, from)
    expect(calls).toHaveLength(model === chat ? 3 : 2)
    expect(calls.every(({ body }) => effort(model.providerID, body) === (model === openai ? "high" : "medium"))).toBe(true)
    if (model === openai) {
      expect(calls.map(({ body }) => ({ store: body.store, include: body.include }))).toEqual(Array.from({ length: 2 }, () => ({ store: false, include: controlBody.include })))
    }
    if (model === chat) expect(calls[1]?.body.messages.some(({ role }: { role: string }) => role === "tool")).toBe(true)
    if (model.providerID === "fuelix-anthropic") expect(calls[0]?.body.thinking).toEqual({ type: "adaptive", display: "summarized" })
    expect(jev.requests.length - classified).toBe(1)
  }
  const rows = await waitFor(async () => {
    const applied = readTelemetry(server).filter((row) => row.point === "reasoningBudget" && row.applied === true)
    return applied.length >= 3 ? applied : undefined
  })
  expect(rows.every((row) => row.mode === "enforce" && row.estimatedSavedTokens === undefined)).toBe(true)
  feed.close()
}, 180_000)

test("named variants, agent settings, prior hooks, and manual-budget models are not overridden", async () => {
  const agentData = await server.api<{data: {request:{settings: unknown}}}>("GET", "/api/agent/jev-reasoning-override")
  expect(agentData.json.data.request.settings).toMatchObject({ reasoningEffort: "high" })
  // The native host can lower the agent's setting to its own default. Assert Jev preserves the actual wire baseline.
  const from = gateway.requests.length
  await prompt(await create(openai, "jev-reasoning-override", control), "Try the configured agent option.", control)
  const controlCall = primary(openai, from)[0]
  expect(controlCall).toBeDefined()
  const configuredEffort: unknown = effort(openai.providerID, controlCall?.body)
  const classified = jev.requests.length
  const actual: unknown[] = []
  for (const [model, agent, text] of [
    [{ ...openai, variant: "high" }, undefined, "Try the selected variant."],
    [openai, "jev-reasoning-override", "Try the configured agent option."],
    [openai, undefined, "Try jev-earlier-reasoning-hook."],
    [manual, undefined, "Do not select a manual token budget."],
  ] as const) {
    const from = gateway.requests.length
    const before = jev.requests.length
    const session = await create(model, agent)
    await prompt(session, text)
    const call = primary(model, from)[0]
    expect(call).toBeDefined()
    actual.push({ text, effort: effort(model.providerID, call?.body), classifications: jev.requests.length - before })
  }
  expect(actual).toEqual([
    { text: "Try the selected variant.", effort: "high", classifications: 0 },
    { text: "Try the configured agent option.", effort: configuredEffort, classifications: 0 },
    { text: "Try jev-earlier-reasoning-hook.", effort: "high", classifications: 0 },
    { text: "Do not select a manual token budget.", effort: undefined, classifications: 0 },
  ])
  expect(jev.requests.length).toBe(classified)
}, 180_000)

test("leaves excluded Chat aliases and explicit provider settings unchanged", async () => {
  const classified = jev.requests.length
  for (const model of excluded) {
    const from = gateway.requests.length
    await prompt(await create(model, undefined, control), "Attempt higher effort in the control.", control)
    await prompt(await create(model), "Attempt higher effort on an excluded model.")
    const requests = primary(model, from)
    expect(requests).toHaveLength(2)
    expect(requests[1]?.body.reasoning).toEqual(requests[0]?.body.reasoning)
  }
  const [overrideOn, overrideOff] = await Promise.all([startServer(true, true), startServer(false, true)])
  try {
    const response = await overrideOn.api<{ data: { settings: unknown } }>("GET", "/api/provider/fuelix-openai")
    expect(response.json.data.settings).toMatchObject({ reasoningMode: "manual", reasoningContext: {}, reasoningEffort: "low" })
    const from = gateway.requests.length
    await prompt(await create(openai, undefined, overrideOff), "Use higher effort with a provider override.", overrideOff)
    await prompt(await create(openai, undefined, overrideOn), "Use higher effort with a provider override.", overrideOn)
    const requests = primary(openai, from)
    expect(requests).toHaveLength(2)
    expect(requests[1]?.body.reasoning).toEqual(requests[0]?.body.reasoning)
  } finally {
    await Promise.all([overrideOn.stop(), overrideOff.stop()])
  }
  expect(jev.requests.length).toBe(classified)
}, 180_000)

test("adaptive Anthropic does not enable thinking on the first trivial turn", async () => {
  const model = cases[2]
  const from = gateway.requests.length
  await prompt(await create(model, undefined, control), "Do this trivial task.", control)
  const session = await create(model)
  const classified = jev.requests.length
  await prompt(session, "Do this trivial task.")
  await prompt(session, "Use higher effort on a substantive task.")
  const requests = primary(model, from)
  expect(requests).toHaveLength(3)
  expect(requests[1]?.body.thinking).toEqual(requests[0]?.body.thinking)
  expect(requests[1]?.body.output_config).toEqual(requests[0]?.body.output_config)
  expect(requests[2]?.body.thinking).toEqual({ type: "adaptive", display: "summarized" })
  expect(requests[2]?.body.output_config?.effort).toBe("high")
  expect(jev.requests.length - classified).toBe(2)
}, 180_000)

test("concurrent isolated sessions keep their own classifier decisions", async () => {
  const [a, b] = await Promise.all([create(chat), create(chat)])
  const from = gateway.requests.length
  const classified = jev.requests.length
  const prompts = ["Concurrent reasoning fixture A", "Concurrent reasoning fixture B uses higher effort"]
  jev.setBehavior(() => ({ kind: "answer", delayMs: 100 }))
  try {
    await Promise.all([prompt(a, prompts[0]!), prompt(b, prompts[1]!)])
  } finally {
    jev.setBehavior(undefined)
  }
  const calls = primary(chat, from)
  expect(calls).toHaveLength(2)
  expect(prompts.map((text) => effort(chat.providerID, calls.find(({ body }) => JSON.stringify(body.messages).includes(text))?.body))).toEqual(["medium", "high"])
  expect(jev.requests.length - classified).toBe(2)
}, 180_000)

test("a failed decision leaves options unchanged and does not lock the session", async () => {
  const session = await create(chat)
  const from = gateway.requests.length
  jev.setBehavior(() => ({ kind: "http", status: 529 }))
  try {
    await prompt(session, "Simulate a classifier failure.")
  } finally {
    jev.setBehavior(undefined)
  }
  await prompt(session, "Retry using higher effort.")
  expect(primary(chat, from).map(({ body }) => effort(chat.providerID, body))).toEqual([undefined, "high"])
}, 180_000)
