import type { JevViewState } from "./jev.ts"

export function createJevView(root: HTMLElement, locale: () => string) {
  const h = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] => {
    const node = root.ownerDocument.createElement(tag)
    if (className) node.className = className
    if (text !== undefined) node.textContent = text
    return node
  }

  const header = h("header", "jev-header")
  header.append(h("h1", "jev-heading", "Jev token savings"), h("p", "meta", "Retained activity on this OpenChamber host, across projects."))

  const notice = h("p", "jev-notice", "Connecting to OpenChamber…")
  notice.setAttribute("aria-hidden", "true")
  const live = h("p", "sr-only", notice.textContent ?? "")
  live.setAttribute("role", "status")

  const summary = h("div", "sec jev-summary")
  summary.hidden = true
  const total = h("span", "jev-total")
  const metric = h("p", "jev-metric")
  metric.append(total, h("span", "jev-unit", "estimated tokens saved"))
  const eventCount = h("p", "meta")
  const detail = h("dl", "jev-detail")
  const breakdown = (label: string) => {
    const row = h("div", "jev-row")
    const value = h("dd", "jev-value")
    row.append(h("dt", "", label), value)
    detail.append(row)
    return value
  }
  const tests = breakdown("Test-output compression")
  const skills = breakdown("Skill pruning")
  summary.append(metric, eventCount, detail)

  const time = h("time", "")
  const stamp = h("p", "meta")
  stamp.hidden = true
  stamp.append("Last updated: ", time)
  const scope = h("div", "jev-scope")
  scope.append(
    h("p", "note", "Estimates count text Jev removed, at roughly four characters per token. Shadow runs and billed token counts are not included."),
    h("p", "meta", "The total can decrease as older records are replaced. Records on a different host or in a custom OpenCode data directory are not included."),
  )
  const settings = h("section", "")
  root.append(header, live, notice, summary, stamp, scope, settings)

  const render = (state: JevViewState) => {
    const data = state.kind === "ready" ? state.data : state.kind === "error" ? state.previous : null
    const events = data ? data.testCompression.appliedEvents + data.skillPruning.appliedEvents : 0
    let message = ""
    let tone = "neutral"
    if (state.kind === "loading") message = "Reading Jev savings…"
    else if (state.kind === "no-host") message = "Not connected to OpenChamber."
    else if (state.kind === "error") {
      tone = "warning"
      message = state.reason === "timeout" ? "OpenChamber did not answer in time."
        : data ? "Could not refresh Jev savings."
        : state.reason === "location" ? "Jev savings are unavailable at this host’s default data location."
        : "Jev savings are unavailable."
      if (data) message += " Showing the last successful read."
      if (data?.incomplete) message += " Some records in that read were incomplete or invalid."
      if (data && !events && !data.incomplete) message += " That read found no applied savings in this host’s default data location."
    } else if (data?.incomplete) {
      tone = "warning"
      message = events ? "Some records could not be read. Savings reflect only readable records."
        : "No applied savings could be read. Some records are incomplete or invalid."
    } else if (!events) message = "No applied savings found in this host’s default data location."
    if (notice.textContent !== message) {
      notice.textContent = message
      live.textContent = message
    }
    notice.hidden = !message
    notice.dataset.tone = tone

    summary.hidden = !data || events === 0
    stamp.hidden = !data
    if (!data) return
    const loc = locale()
    let number: Intl.NumberFormat
    let date: Intl.DateTimeFormat
    const dateOptions = { dateStyle: "medium", timeStyle: "medium" } as const
    try {
      number = new Intl.NumberFormat(loc)
      date = new Intl.DateTimeFormat(loc, dateOptions)
    } catch {
      number = new Intl.NumberFormat("en")
      date = new Intl.DateTimeFormat("en", dateOptions)
    }
    total.textContent = `≈${number.format(data.testCompression.estimatedSavedTokens + data.skillPruning.estimatedSavedTokens)}`
    eventCount.textContent = `${number.format(events)} applied ${events === 1 ? "change" : "changes"}`
    tests.textContent = number.format(data.testCompression.estimatedSavedTokens)
    skills.textContent = number.format(data.skillPruning.estimatedSavedTokens)
    time.dateTime = data.updatedAt
    time.textContent = date.format(Date.parse(data.updatedAt))
  }

  return { render, settings }
}
