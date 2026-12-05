/**
 * Development preview, not shipped. Shows the real built panel in sandboxed
 * iframes, each driven by the mock host with a fake report. No real service,
 * model, or file is used.
 * Run: bun test/preview/serve.ts, then open http://localhost:4319/test/preview/
 */
import { reportPath } from "../../panel/hash.ts"
import { json, OTHER_PROJECT, PROJECT, scenarios } from "../support/fixtures.ts"
import { createMockHost, LIGHT_THEME, type FileAnswer } from "../support/mock-host.ts"

type Case = {
  label: string
  directory: string | null
  answer: FileAnswer | null
  light?: boolean
  width?: number
  jev?: boolean
  height: number
}

const report = (value: unknown): FileAnswer => ({ content: json(value) })

const CASES: Case[] = [
  { label: "Models added", directory: PROJECT, answer: report(scenarios.added), height: 1400 },
  { label: "No change (earlier change kept)", directory: PROJECT, answer: report(scenarios.unchanged), height: 1400 },
  { label: "Changes found, reload failed", directory: PROJECT, answer: report(scenarios.reloadFailed), height: 1400 },
  { label: "No FueliX key", directory: PROJECT, answer: report(scenarios.noKey), height: 1400 },
  { label: "Rejected result", directory: PROJECT, answer: report(scenarios.rejected), height: 1400 },
  { label: "Check failed", directory: PROJECT, answer: report(scenarios.failed), height: 1400 },
  { label: "Out of date report", directory: PROJECT, answer: report(scenarios.stale), height: 1400 },
  { label: "First check running", directory: PROJECT, answer: report(scenarios.firstCheckPending), height: 1400 },
  { label: "No report", directory: OTHER_PROJECT, answer: null, height: 420 },
  { label: "File access not approved", directory: PROJECT, answer: { code: "NOT_GRANTED" }, height: 420 },
  { label: "Damaged report", directory: PROJECT, answer: { content: "{ half" }, height: 420 },
  { label: "No project open", directory: null, answer: report(scenarios.global), height: 1400 },
  { label: "Light theme", directory: PROJECT, answer: report(scenarios.added), light: true, height: 1400 },
  { label: "Narrow rail (300px)", directory: PROJECT, answer: report(scenarios.rejected), width: 300, height: 1700 },
  {
    label: "Narrow rail (300px), light",
    directory: PROJECT,
    answer: report(scenarios.failed),
    light: true,
    width: 300,
    height: 1700,
  },
  { label: "Model history: change from another chat (300px)", directory: PROJECT, answer: report(scenarios.history), width: 300, height: 1900 },
  { label: "Model history (300px), light", directory: PROJECT, answer: report(scenarios.history), light: true, width: 300, height: 1900 },
  { label: "Model history: long, older history omitted", directory: PROJECT, answer: report(scenarios.historyLong), height: 2000 },
  {
    label: "Model history could not be read",
    directory: PROJECT,
    answer: report({ ...scenarios.unchanged, modelHistory: { since: "soon", truncated: false, entries: [] } }),
    height: 1500,
  },
  { label: "Model history: none yet", directory: PROJECT, answer: report(scenarios.historyNull), width: 300, height: 1500 },
  { label: "Jev (300px)", directory: PROJECT, answer: report(scenarios.added), jev: true, width: 300, height: 500 },
  { label: "Jev, light (300px)", directory: PROJECT, answer: report(scenarios.added), jev: true, light: true, width: 300, height: 500 },
]

const grid = document.getElementById("grid")!
const only = new URLSearchParams(location.search).get("case")

for (const [index, item] of CASES.entries()) {
  if (only !== null && (only === "jev" ? !item.jev : Number(only) !== index)) continue
  const figure = document.createElement("figure")
  const caption = document.createElement("figcaption")
  caption.textContent = `${index}. ${item.label}`
  const frame = document.createElement("iframe")
  frame.setAttribute("sandbox", "allow-scripts")
  frame.title = item.label
  frame.style.width = `${item.width ?? 360}px`
  frame.style.height = `${item.height}px`
  frame.style.background = item.light ? LIGHT_THEME.tokens.background : "#151313"
  figure.append(caption, frame)
  grid.append(figure)

  const mock = createMockHost({ post: (data) => frame.contentWindow?.postMessage(data, "*") })
  if (item.light) mock.setTheme(LIGHT_THEME)
  if (item.jev) {
    let reads = 0
    const count = document.createElement("p")
    count.textContent = "Jev reads: 0"
    const toggle = document.createElement("button")
    toggle.type = "button"
    toggle.textContent = "Hide frame"
    toggle.onclick = () => {
      const hide = frame.style.opacity !== "0"
      frame.style.opacity = hide ? "0" : "1"
      frame.inert = hide
      toggle.textContent = hide ? "Show frame" : "Hide frame"
    }
    figure.insertBefore(toggle, frame)
    figure.insertBefore(count, frame)
    mock.setService((call) => {
      if (call.method !== "GET" || call.path !== "/jev-summary") return { code: "NO_SERVICE" }
      count.textContent = `Jev reads: ${++reads}`
      return { status: 200, body: JSON.stringify({ ok: true, data: {
        updatedAt: new Date().toISOString(), incomplete: false,
        testCompression: { appliedEvents: 10, estimatedSavedTokens: 9761 },
        skillPruning: { appliedEvents: 6, estimatedSavedTokens: 3196 },
      } }) }
    })
  }
  void reportPath(item.directory).then((path) => {
    if (item.answer) mock.files.set(path, item.answer)
  })
  window.addEventListener("message", (event) => {
    if (event.source !== frame.contentWindow) return
    const data = event.data as { type?: string }
    if (data?.type === "hello") {
      void reportPath(item.directory).then(() => mock.ready(item.directory))
      return
    }
    mock.receive(event.data)
  })
  frame.src = "/panel/index.html"
}
