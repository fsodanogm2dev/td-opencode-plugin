import { mountTabs } from "@openchamber/sdk/ui"

export type StatusTab = "setup" | "jev"
const items: { id: StatusTab; label: string }[] = [
  { id: "setup", label: "Plugin setup" },
  { id: "jev", label: "Jev" },
]

export function mountStatusTabs(root: HTMLElement, panels: Record<StatusTab, HTMLElement>, onChange: (id: StatusTab) => void) {
  const slot = root.ownerDocument.createElement("div")
  root.replaceChildren(slot, panels.setup, panels.jev)

  const sync = (active: StatusTab) => {
    for (const { id } of items) {
      const tab = slot.querySelector<HTMLButtonElement>(`[role="tab"][data-id="${id}"]`)
      if (tab) {
        tab.id = `tab-${id}`
        tab.setAttribute("aria-controls", `panel-${id}`)
      }
      const panel = panels[id]
      panel.id = `panel-${id}`
      panel.setAttribute("role", "tabpanel")
      panel.setAttribute("aria-labelledby", `tab-${id}`)
      panel.tabIndex = 0
      panel.hidden = id !== active
    }
  }

  const tabs = mountTabs(slot, {
    items,
    activeId: "setup",
    trackBackground: true,
    onChange: (id) => {
      if (id !== "setup" && id !== "jev") return
      const wasFocused = slot.contains(root.ownerDocument.activeElement)
      tabs.update({ activeId: id })
      sync(id)
      // SDK 2.7 recreates its buttons on update. Keep focus for click/Enter as well as arrow navigation.
      if (wasFocused) root.ownerDocument.getElementById(`tab-${id}`)?.focus({ preventScroll: true })
      onChange(id)
    },
  })
  slot.querySelector('[role="tablist"]')?.setAttribute("aria-label", "TD-Plugin extension views")
  sync("setup")
  return tabs
}
