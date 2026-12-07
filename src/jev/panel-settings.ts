import { isJevCredentialSource, type JevCredentialSource, type JevMode } from "./types.ts"

const POINTS = ["skillPruning", "testCompression", "reasoningBudget"] as const
export type PanelJevSettings = Readonly<Record<(typeof POINTS)[number], JevMode> & { credentials: JevCredentialSource }>
export type PanelJevStatus = "unknown" | "applied" | "explicit-configuration"
export interface PanelJevView {
  readonly settings: PanelJevSettings
  readonly status: PanelJevStatus
}

export const PANEL_JEV_OFF: PanelJevSettings = Object.freeze({
  credentials: "typesafe", skillPruning: "off", testCompression: "off", reasoningBudget: "off",
})

export function exactRecord(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}

export function parsePanelJevSettings(value: unknown): PanelJevSettings | undefined {
  if (!exactRecord(value, ["credentials", ...POINTS])) return undefined
  const { credentials, skillPruning, testCompression, reasoningBudget } = value
  const mode = (value: unknown): value is JevMode => value === "off" || value === "shadow" || value === "enforce"
  if (isJevCredentialSource(credentials) && mode(skillPruning) && mode(testCompression) && mode(reasoningBudget)) {
    return { credentials, skillPruning, testCompression, reasoningBudget }
  }
}
