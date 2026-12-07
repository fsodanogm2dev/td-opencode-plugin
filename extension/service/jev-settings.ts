import { type PanelJevSettings, type PanelJevView } from "../../src/jev/panel-settings.ts"
import { JevSettingsLocationError, type JevSettingsStore } from "../../src/jev/panel-settings-store.ts"
import { ApiError } from "./contract.ts"

export interface JevSettingsService {
  read(): Promise<PanelJevView>
  save(settings: PanelJevSettings): Promise<PanelJevView>
}

export function createJevSettingsService(getStore: () => Pick<JevSettingsStore, "read" | "save" | "leases">): JevSettingsService {
  let reading: Promise<PanelJevView> | undefined
  let saving = false

  const rethrow = (error: unknown, fallback: "JEV_SETTINGS_READ_FAILED" | "JEV_SETTINGS_WRITE_FAILED"): never => {
    if (error instanceof ApiError) throw error
    throw new ApiError(error instanceof JevSettingsLocationError ? "JEV_SETTINGS_LOCATION_UNSUPPORTED" : fallback)
  }

  async function inspect() {
    try {
      const store = getStore()
      const before = await store.read()
      const leases = await store.leases()
      const desired = await store.read()
      // An explicit location never consumes panel settings, but it must not prevent another location from opting out.
      const managed = leases.filter((lease) => lease.source === "panel")
      const connected = managed.length > 0
      const explicit = !connected && leases.some((lease) => lease.source === "explicit")
      const applied = before.revision === desired.revision && connected && managed.every((lease) => lease.revision === desired.revision)
      const view: PanelJevView = {
        settings: desired.settings,
        status: explicit ? "explicit-configuration" : applied ? "applied" : "unknown",
      }
      return { store, view, connected }
    } catch (error) {
      return rethrow(error, "JEV_SETTINGS_READ_FAILED")
    }
  }

  return {
    read: () => reading ??= inspect().then(({ view }) => view).finally(() => { reading = undefined }),
    async save(settings) {
      if (saving) throw new ApiError("JEV_SETTINGS_BUSY")
      saving = true
      try {
        const { store, view, connected } = await inspect()
        if (view.status === "explicit-configuration") throw new ApiError("JEV_SETTINGS_EXPLICIT_CONFIGURATION")
        if (!connected) throw new ApiError("JEV_SETTINGS_RUNTIME_UNAVAILABLE")
        const saved = await store.save(settings)
        // Persistence is not an acknowledgment. GET reports the revision confirmed by the plugin.
        return { settings: saved.settings, status: "unknown" }
      } catch (error) {
        return rethrow(error, "JEV_SETTINGS_WRITE_FAILED")
      } finally {
        saving = false
      }
    },
  }
}
