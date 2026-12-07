/**
 * Jev setup. Disabled (the default) registers nothing, reads nothing, and sends nothing.
 *
 * Enabled, it registers in this order, and one failure disposes everything registered so far and throws a constant
 * error (`JEV_SETUP_FAILED`), so no TypeSafe text reaches the outer log:
 *
 * 1. In TypeSafe credential mode, the `typesafe-ai` integration for `/connect`.
 * 2. The shell hook that removes `TYPESAFE_API_KEY` from agent shell commands (`scrubShellEnv`).
 * 3. The shared runtime: key provider, client, telemetry writer, and private log store. Creating it reads no key.
 *    The key resolves on the first check, so a later `/connect` takes effect.
 * 4. One group of hooks per point whose mode is not `off`.
 *
 * Cleanup disposes the hooks in reverse order, then the runtime: it aborts every request and background task and
 * flushes telemetry. No bootstrap request leaves the process.
 */

import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { defaultExec, type ExecFn, type KeychainCache } from "../fuelix/credentials.ts"
import { loadCatalog } from "../fuelix/catalog.ts"
import type { Logger } from "../log.ts"
import { defaultJevRoot, JevArtifacts } from "./artifacts.ts"
import type { JevCache } from "./cache.ts"
import { createJevClient, type FetchFn } from "./client.ts"
import { createClassifierKeyProvider, createJevKeyProvider, TYPESAFE_ENV_NAME, TYPESAFE_INTEGRATION_ID } from "./credentials.ts"
import type { JevOptions } from "./options.ts"
import { registerReasoning } from "./points/reasoning.ts"
import { registerSafety, type Registration } from "./points/safety.ts"
import { registerSkills } from "./points/skills.ts"
import { registerTestOutput } from "./points/test-output.ts"
import { createJevRuntime, type ModelListEntry } from "./runtime.ts"
import { createJevTelemetry } from "./telemetry.ts"
import type { Env } from "./types.ts"

export const JEV_SETUP_FAILED = "Jev setup failed"

type Cleanup = () => Promise<void> | void

/** Injection points for tests. Every field has a production default. */
export interface JevDeps {
  readonly fetch?: FetchFn
  readonly exec?: ExecFn
  readonly env?: Env
  readonly platform?: string
  readonly homeDir?: string
  /** Clock in milliseconds. */
  readonly now?: () => number
  /** Existence check for the legacy `jev.json`. Its content is never read. */
  readonly fileExists?: (path: string) => boolean
  readonly keychainCache?: KeychainCache
  /** Defaults to the process-wide cache. */
  readonly cache?: JevCache
  /** Artifact root. Defaults to `defaultJevRoot(env, homeDir)`. */
  readonly root?: string
  /** Set to `false` to skip the cleanup of old logs at startup. */
  readonly cleanupLogs?: boolean
  /** A live reconfiguration must not acknowledge a failed unregistration. */
  readonly strictCleanup?: boolean
}

/** Paths where the legacy plugin read `jev.json`. Only their existence is checked. */
export function legacyConfigPaths(env: Env, homeDir: string): string[] {
  const paths = [join(homeDir, ".config", "opencode", "jev.json")]
  const xdg = env.XDG_CONFIG_HOME
  if (xdg && isAbsolute(xdg) && !xdg.includes("\0")) paths.unshift(join(xdg, "opencode", "jev.json"))
  return [...new Set(paths)]
}

const noop: Cleanup = () => undefined

export async function setupJev(ctx: Plugin.Context, options: JevOptions, log: Logger, deps: JevDeps = {}): Promise<Cleanup> {
  if (!options.enabled) return noop

  const env = deps.env ?? process.env
  const home = deps.homeDir ?? homedir()
  const classifier = options.credentials === "openchamber-classifier"
  const registrations: Registration[] = []
  let runtimeDispose: (() => Promise<void>) | undefined
  let logCleanup: Promise<unknown> | undefined

  const rollback = async (): Promise<void> => {
    // Abort first. OpenCode can still be executing a callback captured before its registration is removed.
    const disposal = runtimeDispose?.()
    const failed: Registration[] = []
    for (const registration of registrations.splice(0).reverse()) {
      try { await registration.dispose() } catch { failed.push(registration) }
    }
    await disposal?.catch(() => undefined)
    await logCleanup
    if (deps.strictCleanup && failed.length) {
      registrations.push(...failed.reverse())
      throw new Error(JEV_SETUP_FAILED)
    }
  }

  try {
    // 1. Integration, for /connect.
    if (!classifier) {
      registrations.push(
        await ctx.integration.transform((integrations) => {
          if (!integrations.get(TYPESAFE_INTEGRATION_ID)) {
            integrations.method.update({ integrationID: TYPESAFE_INTEGRATION_ID, method: { type: "key", label: "TypeSafe API key" } })
          }
          integrations.update(TYPESAFE_INTEGRATION_ID, (integration) => {
            integration.name = "TypeSafe"
          })
          integrations.method.update({ integrationID: TYPESAFE_INTEGRATION_ID, method: { type: "env", names: [TYPESAFE_ENV_NAME] } })
        }),
      )
    }

    // 2. Shell hook.
    if (options.scrubShellEnv) {
      registrations.push(
        await ctx.shell.hook("create.before", (event) => {
          delete event.env[TYPESAFE_ENV_NAME]
        }),
      )
    }

    // The legacy file holds a clear-text key. Only its existence is checked, to point the user to the migration.
    if (!classifier) {
      const exists = deps.fileExists ?? existsSync
      try {
        if (legacyConfigPaths(env, home).some((path) => exists(path))) {
          log.warn("A legacy Jev file (jev.json) exists. This plugin does not read it. Store the TypeSafe key in the Keychain, /connect, or TYPESAFE_API_KEY.")
        }
      } catch {
        // The check is advisory.
      }
    }

    // 3. Runtime.
    const points = options.points
    const anyPoint = Object.values(points).some((point) => point.mode !== "off")
    if (anyPoint) {
      const keyOptions = { env, log, ...(deps.now ? { now: deps.now } : {}) }
      const keys = classifier
        ? createClassifierKeyProvider({ ...keyOptions, homeDir: home })
        : createJevKeyProvider({
            ...keyOptions,
            keychainService: options.keychainService,
            platform: deps.platform ?? process.platform,
            exec: deps.exec ?? defaultExec,
            integration: ctx.integration,
            ...(deps.keychainCache ? { keychainCache: deps.keychainCache } : {}),
          })
      const client = createJevClient({
        ...(classifier ? {} : { baseURL: options.baseURL }),
        model: options.model,
        keys,
        locationScope: ctx.location?.directory ?? "",
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        ...(deps.cache ? { cache: deps.cache } : {}),
      })
      const root = deps.root ?? defaultJevRoot(env, home)
      const telemetry = createJevTelemetry({ root, enabled: options.telemetry, log, ...(deps.now ? { now: deps.now } : {}) })
      let artifacts: JevArtifacts | undefined
      if (points.testCompression.mode === "enforce") {
        try {
          artifacts = new JevArtifacts(root, deps.now ? { now: deps.now } : {})
        } catch {
          log.warn("Jev log store is unavailable; test-output compression leaves outputs unchanged")
        }
      }
      const listModels = async () => (await ctx.model.list()).data as unknown as readonly ModelListEntry[]
      let catalog: ReturnType<typeof loadCatalog> | undefined
      const runtime = createJevRuntime({
        client,
        keys,
        telemetry,
        ...(artifacts ? { artifacts } : {}),
        listModels,
        reasoningTarget: async (model, agentID) => {
          const { catalog: curated } = await (catalog ??= loadCatalog())
          const entry = curated.models[model.id]
          // Uncatalogued models can have generated placeholder variants. Do not treat them as gateway support.
          if (entry?.provider !== model.providerID || entry.reasoning !== true || entry.kind !== "chat") return undefined
          const [models, agent, provider] = await Promise.all([listModels(), ctx.agent.get({ agentID }), ctx.provider.get({ providerID: model.providerID })])
          const matches = models.filter((m) => m.providerID === model.providerID && m.id === model.id && (m.modelID === undefined || m.modelID === model.id))
          if (matches.length !== 1 || agent.data?.id !== agentID || provider.data?.id !== model.providerID) return undefined
          return { model: matches[0]!, agent: agent.data, provider: provider.data }
        },
        log,
        ...(deps.now ? { now: deps.now } : {}),
      })
      runtimeDispose = () => runtime.dispose()

      if (artifacts && deps.cleanupLogs !== false) logCleanup = artifacts.cleanup().catch(() => undefined)

      // 4. Points.
      if (points.safetyPreCheck.mode !== "off") registrations.push(...(await registerSafety(ctx, runtime, points.safetyPreCheck)))
      if (points.testCompression.mode !== "off") registrations.push(...(await registerTestOutput(ctx, runtime, points.testCompression)))
      if (points.skillPruning.mode !== "off") registrations.push(...(await registerSkills(ctx, runtime, points.skillPruning)))
      if (points.reasoningBudget.mode !== "off") registrations.push(...(await registerReasoning(ctx, runtime, points.reasoningBudget)))
    }
  } catch {
    await rollback().catch(() => undefined)
    throw new Error(JEV_SETUP_FAILED)
  }

  log.info("Jev enabled", {
    safetyPreCheck: options.points.safetyPreCheck.mode,
    testCompression: options.points.testCompression.mode,
    skillPruning: options.points.skillPruning.mode,
    reasoningBudget: options.points.reasoningBudget.mode,
  })

  let cleanup: Promise<void> | undefined
  return () => cleanup ??= rollback().catch((error: unknown) => {
    cleanup = undefined
    throw error
  })
}
