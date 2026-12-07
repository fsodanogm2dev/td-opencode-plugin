/**
 * td-opencode-plugin entry point.
 *
 * OpenCode V2 reads the default export's `id` and `setup`. The plugin imports only types from
 * `@opencode/plugin`, so it has no runtime dependencies.
 */

import type { Plugin } from "@opencode/plugin"
import { setupFuelix } from "./fuelix/index.ts"
import { setupJev } from "./jev/index.ts"
import { createFileManualCheckSource, type ManualCheckSource } from "./fuelix/manual-check.ts"
import { createRemoteModelCardFetcher, type ModelCardFetcher } from "./fuelix/model-cards.ts"
import { createFileStatusWriter, type StatusReportWriter } from "./fuelix/status.ts"
import { createLogger } from "./log.ts"
import { parseOptions } from "./options.ts"

export const PLUGIN_ID = "td-opencode-plugin"

type Cleanup = () => Promise<void> | void

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The setup steps. Tests replace them to prove the order and the failure isolation. */
export interface PluginSteps {
  readonly setupFuelix: typeof setupFuelix
  readonly setupJev: typeof setupJev
  readonly statusReport: () => StatusReportWriter
  /** Source of manual check requests. The default reads the file below the home directory. */
  readonly manualCheck?: () => ManualCheckSource
  /** Remote fallback fetcher for model cards not in the catalog or OpenCode's upstream registry. */
  readonly fetchModelCards?: () => ModelCardFetcher
}

const defaultSteps: PluginSteps = { setupFuelix, setupJev, statusReport: createFileStatusWriter }

export function createPlugin(steps: PluginSteps = defaultSteps, jevSetup: typeof setupJev = steps.setupJev): Plugin.Plugin {
  return {
    id: PLUGIN_ID,
    async setup(ctx) {
      const options = parseOptions(ctx.options)
      const log = createLogger({ debug: options.debug })
      for (const warning of options.warnings) log.warn(warning)

      // Order: FueliX, then Jev. Each step has its own try/catch, and cleanup runs in reverse.
      const cleanups: Cleanup[] = []

      // A FueliX setup failure is logged and does not stop OpenCode.
      try {
        cleanups.push(await steps.setupFuelix(ctx, options.fuelix, log, {
            statusReport: steps.statusReport(),
            manualCheck: steps.manualCheck?.() ?? createFileManualCheckSource(),
            fetchModelCards: steps.fetchModelCards?.() ?? createRemoteModelCardFetcher(),
          }))
      } catch (error) {
        log.error("FueliX setup failed", { error: errorMessage(error) })
      }

      // Jev is independent of FueliX. Its error text is never logged, because it could carry
      // TypeSafe data.
      try {
        cleanups.push(await jevSetup(ctx, options.jev, log))
      } catch {
        log.error("Jev setup failed")
      }

      return async () => {
        for (const cleanup of cleanups.reverse()) {
          try {
            await cleanup()
          } catch (error) {
            log.warn("cleanup failed", { error: errorMessage(error) })
          }
        }
      }
    },
  }
}

export default createPlugin()
