import { HostRequestError, type HostClient } from "@openchamber/sdk"
import { exactRecord, parsePanelJevSettings, type PanelJevSettings, type PanelJevView } from "../../src/jev/panel-settings.ts"

type Field = keyof PanelJevSettings
const MODES = [["off", "Off"], ["shadow", "Shadow"], ["enforce", "Enforce"]] as const
const FIELDS = {
  skillPruning: ["Skill pruning", "Shortens the skill list in the prompt.", MODES],
  testCompression: ["Failed test and build output", "Shortens long shell output from failed tests and builds.", MODES],
  reasoningBudget: ["Reasoning budget", "Changes reasoning effort on supported models and can affect answer quality.", MODES],
  credentials: ["Credential source", "TypeSafe uses the plugin’s existing credentials. OpenChamber requires a Custom classifier endpoint with a key; other classifier providers are not reused. Manage keys and endpoints outside this panel.",
    [["typesafe", "TypeSafe"], ["openchamber-classifier", "OpenChamber classifier"]]],
} as const satisfies { [K in Field]: readonly [string, string, readonly (readonly [PanelJevSettings[K], string])[]] }
type Edits = { -readonly [K in Field]?: PanelJevSettings[K] }
const KEYS = Object.keys(FIELDS) as Field[]
const same = (a: PanelJevSettings, b: PanelJevSettings) => KEYS.every((key) => a[key] === b[key])

const EXPLICIT = "OpenCode plugin options take precedence. The reporting local plugin instances do not use these panel settings."
const UNCONFIRMED_SAVE = "Could not confirm the save."
const ERRORS: Readonly<Record<string, string>> = {
  JEV_SETTINGS_LOCATION_UNSUPPORTED: "Jev settings are unavailable at this host’s default data location.",
  JEV_SETTINGS_RUNTIME_UNAVAILABLE: "No compatible OpenCode plugin instance has reported from this host. Open a session with the updated plugin, then try again.",
  JEV_SETTINGS_EXPLICIT_CONFIGURATION: EXPLICIT,
  JEV_SETTINGS_READ_FAILED: "Could not read the saved Jev settings.",
  JEV_SETTINGS_WRITE_FAILED: "Could not save the Jev settings on this host.",
  JEV_SETTINGS_BUSY: "Another Jev settings save is in progress. Try again when it finishes.",
  INVALID_REQUEST: "The service rejected these Jev settings. Check that the panel and extension service are both up to date.",
  NOT_FOUND: "This extension service does not support Jev settings. Update the extension.",
  NO_SERVICE: "The extension service is unavailable. Check that the extension is enabled and approved in OpenChamber.",
}

type Answer = { ok: true; data: PanelJevView } | { ok: false; code: string }

async function request(host: Pick<HostClient, "serviceRequest">, settings?: PanelJevSettings): Promise<Answer> {
  try {
    // GuestRequest has no headers field; the service accepts JSON even if the proxy omits Content-Type.
    const result = await host.serviceRequest(settings
      ? { method: "POST", path: "/jev-settings", body: JSON.stringify(settings) }
      : { method: "GET", path: "/jev-settings" })
    if (result.status === 404) return { ok: false, code: "NOT_FOUND" }
    if (result.body.length > 4096) return { ok: false, code: "UNKNOWN" }
    const response: unknown = JSON.parse(result.body)
    if (result.status >= 400 && exactRecord(response, ["ok", "error"]) && response.ok === false &&
        exactRecord(response.error, ["code", "message"]) && typeof response.error.code === "string") {
      return { ok: false, code: response.error.code }
    }
    if (result.status === (settings ? 202 : 200) && exactRecord(response, ["ok", "data"]) && response.ok === true &&
        exactRecord(response.data, ["settings", "status"])) {
      const saved = parsePanelJevSettings(response.data.settings)
      const { status } = response.data
      if (saved && (status === "unknown" || (!settings && (status === "applied" || status === "explicit-configuration"))) &&
          (!settings || same(saved, settings))) {
        return { ok: true, data: { settings: saved, status } }
      }
    }
  } catch (error) {
    if (error instanceof HostRequestError) return { ok: false, code: error.code }
  }
  return { ok: false, code: "UNKNOWN" }
}

export function mountJevSettings(root: HTMLElement, host: Pick<HostClient, "serviceRequest">) {
  const doc = root.ownerDocument
  const h = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string): HTMLElementTagNameMap[K] => {
    const node = doc.createElement(tag)
    if (className) node.className = className
    if (text !== undefined) node.textContent = text
    return node
  }
  root.className = "sec jev-settings"
  const title = h("h2", "sec-title", "Jev settings")
  title.id = "jev-settings-title"
  root.setAttribute("aria-labelledby", title.id)
  const modes = h("p", "note", "Off skips a check. Shadow evaluates without changing requests or results. Enforce can change prompts, shell output, or reasoning effort.")
  modes.id = "jev-mode-help"
  const data = h("p", "meta", "Jev can send selected prompt text, skill IDs and descriptions, or redacted failure excerpts to the selected endpoint.")
  const form = h("form", "jev-settings-form")
  const controls = new Map<Field, HTMLSelectElement>()
  for (const key of KEYS) {
    const [label, help, choices] = FIELDS[key]
    const row = h("div", "jev-settings-row")
    const select = h("select")
    select.id = `jev-${key}`
    select.name = key
    const caption = h("label", "fact-label", label)
    caption.htmlFor = select.id
    const hint = h("p", "meta", help)
    hint.id = `${select.id}-help`
    select.setAttribute("aria-describedby", key === "credentials" ? hint.id : `${hint.id} ${modes.id}`)
    const placeholder = h("option", "", "Not loaded")
    placeholder.value = ""
    placeholder.disabled = true
    select.append(placeholder)
    for (const [value, name] of choices) {
      const option = h("option", "", name)
      option.value = value
      select.append(option)
    }
    controls.set(key, select)
    row.append(caption, select, hint)
    form.append(row)
  }
  const action = h("div", "jev-settings-actions")
  const save = h("button", "jev-settings-save")
  // OpenChamber can embed the panel without allow-forms, which blocks native submit events.
  save.type = "button"
  const spinner = h("span", "jev-settings-spinner")
  spinner.setAttribute("aria-hidden", "true")
  const saveLabel = h("span", "jev-settings-save-label", "Save settings")
  save.append(spinner, saveLabel)
  const status = h("p", "jev-settings-status note")
  status.id = "jev-settings-status"
  status.setAttribute("role", "status")
  save.setAttribute("aria-describedby", status.id)
  action.append(save, status)
  form.append(action)
  root.append(title, modes, data, form)

  let active = false
  let disconnected = false
  let disposed = false
  let generation = 0
  let reading = false
  let saving = false
  let fresh = false
  let saved: PanelJevView | undefined
  const edits: Edits = {}
  let accepted: PanelJevSettings | undefined
  let readFailure = ""
  let saveFailure: { message: string; unconfirmed?: PanelJevSettings } | undefined
  let flash: ReturnType<typeof setTimeout> | undefined

  const draft = () => saved ? { ...saved.settings, ...edits } : undefined
  const canEdit = () => active && !!saved && saved.status !== "explicit-configuration" && !saving
  const canSave = () => canEdit() && fresh && !reading && Object.keys(edits).length > 0

  const render = () => {
    const values = draft()
    for (const [key, select] of controls) {
      const value = values?.[key] ?? ""
      if (select.value !== value) select.value = value
      select.disabled = !canEdit()
    }
    save.disabled = !canSave()
    save.dataset.state = saving ? "saving" : flash !== undefined ? "saved" : "idle"
    saveLabel.textContent = saving ? "Saving…" : flash !== undefined ? "Saved" : "Save settings"
    const message = saving ? "Saving Jev settings…"
      : readFailure || (disconnected ? "Not connected to OpenChamber."
        : saved?.status === "explicit-configuration" ? EXPLICIT
        : saveFailure ? saveFailure.message
        : !fresh && reading ? "Reading Jev settings…"
        : saved?.status === "applied" ? "Applied locally. All reporting OpenCode plugin instances managed by this panel confirmed the saved settings. This does not check the current session or classifier."
        : accepted ? "Saved on this host. Waiting for local OpenCode confirmation."
        : saved ? "Local application is unconfirmed."
        : active ? "Reading Jev settings…" : "Connecting to OpenChamber…")
    const text = Object.keys(edits).length && !saving ? `${message} You have unsaved changes.` : message
    if (status.textContent !== text) status.textContent = text
  }

  const setSaved = (answer: PanelJevView) => {
    saved = answer
    for (const key of KEYS) if (edits[key] === answer.settings[key]) delete edits[key]
  }

  const refresh = async () => {
    if (!active || disposed || saving || reading) return
    const ticket = generation
    reading = true
    render()
    const answer = await request(host)
    reading = false
    if (!active || disposed) return
    if (ticket !== generation) { void refresh(); return }
    fresh = answer.ok
    if (answer.ok) {
      readFailure = ""
      setSaved(answer.data)
      if (saveFailure?.unconfirmed && same(saveFailure.unconfirmed, answer.data.settings)) {
        accepted = answer.data.settings
        saveFailure = undefined
      }
      if (accepted && (answer.data.status !== "unknown" || !same(accepted, answer.data.settings))) accepted = undefined
    } else {
      readFailure = answer.code === "HOST_TIMEOUT" ? "OpenChamber did not answer the settings request in time."
        : Object.hasOwn(ERRORS, answer.code) ? ERRORS[answer.code]! : "Could not read the saved Jev settings."
      if (readFailure !== EXPLICIT && saved) readFailure += " Showing the last read and any unsaved edits."
    }
    render()
  }

  const readControls = () => parsePanelJevSettings(Object.fromEntries([...controls].map(([key, select]) => [key, select.value])))
  const edit = <K extends Field>(key: K, next: PanelJevSettings) => {
    if (next[key] === saved?.settings[key]) delete edits[key]
    else edits[key] = next[key]
  }
  const change = (event: Event) => {
    const key = KEYS.find((field) => controls.get(field) === event.target)
    const values = readControls()
    if (!key || !values || !canEdit()) { render(); return }
    edit(key, values)
    saveFailure = undefined
    if (flash !== undefined) { clearTimeout(flash); flash = undefined }
    render()
  }
  const saveSettings = async () => {
    const wanted = draft()
    const values = readControls()
    if (disposed || !wanted || !values || !same(wanted, values) || !canSave()) return
    const ticket = generation
    saving = true
    saveFailure = undefined
    render()
    const answer = await request(host, values)
    if (disposed) return
    saving = false
    if (answer.ok) {
      accepted = answer.data.settings
      setSaved(answer.data)
      if (flash !== undefined) clearTimeout(flash)
      flash = setTimeout(() => { flash = undefined; render() }, 1800)
    } else {
      if (answer.code === "JEV_SETTINGS_EXPLICIT_CONFIGURATION" && saved) {
        saved = { ...saved, status: "explicit-configuration" }
      } else {
        const message = Object.hasOwn(ERRORS, answer.code) ? ERRORS[answer.code] : undefined
        saveFailure = message ? { message } : { message: UNCONFIRMED_SAVE, unconfirmed: values }
      }
    }
    render()
    // A request may have completed while the panel was hidden. Recheck on reentry, never retry the write.
    if (ticket !== generation || saveFailure?.unconfirmed) void refresh()
  }
  const onSave = () => { void saveSettings() }
  const onSubmit = (event: Event) => { event.preventDefault(); void saveSettings() }
  form.addEventListener("change", change)
  form.addEventListener("submit", onSubmit)
  save.addEventListener("click", onSave)
  render()

  return {
    refresh,
    setActive(show: boolean) {
      if (disposed || active === show) return
      active = show
      fresh = false
      generation += 1
      if (show) {
        disconnected = false
        void refresh()
      }
      render()
    },
    noHost() { disconnected = true; render() },
    dispose() {
      disposed = true
      active = false
      if (flash !== undefined) clearTimeout(flash)
      form.removeEventListener("change", change)
      form.removeEventListener("submit", onSubmit)
      save.removeEventListener("click", onSave)
      render()
    },
  }
}
