/**
 * Entry of the TD-Plugin service. The OpenChamber host starts it (`service/main.js`) and sets
 * `OPENCHAMBER_SERVICE_PORT` and `OPENCHAMBER_SERVICE_TOKEN`. It listens on 127.0.0.1 only.
 *
 * The service writes one request file for the manual model check (`~/.td-opencode-plugin/requests/model-check.json`).
 * It exposes no model-facing tool.
 */
import { homedir } from "node:os"
import { join } from "node:path"
import { hostJevSettingsStore } from "../../src/jev/panel-settings-store.ts"
import { createApp } from "./app.ts"
import { createHttpServer } from "./http.ts"
import { createJevSettingsService } from "./jev-settings.ts"
import { createJevSummaryReader } from "./jev-summary.ts"
import { nodeRuntime } from "./ports.ts"

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT)
const token = process.env.OPENCHAMBER_SERVICE_TOKEN

if (!Number.isInteger(port) || port <= 0 || port > 65535 || !token) {
  console.error("td-plugin service: OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required")
  process.exit(1)
}

const home = homedir()
const app = createApp({
  runtime: nodeRuntime(),
  root: join(home, ".td-opencode-plugin"),
  jevSummary: createJevSummaryReader(home, process.env.XDG_DATA_HOME),
  jevSettings: createJevSettingsService(() => hostJevSettingsStore()),
  token,
  // Log fixed codes only. Never log tokens, paths, commands, or request bodies.
  log: (code) => console.error(`td-plugin service: ${code}`),
})

const server = createHttpServer(app)
server.listen(port, "127.0.0.1")
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => server.close(() => process.exit(0)))
}
