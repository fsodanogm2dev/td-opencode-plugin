export const MAX_SKILLS = 64
export const MAX_BLOCK_CHARS = 400_000
export const SKILL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&#39;": "'" }
export const decodeSkillText = (value: string): string => value.replace(/&(?:amp|lt|gt|quot|apos|#39);/g, (entity) => ENTITIES[entity] ?? entity)

export interface AdvertisedSkill {
  readonly id: string
  readonly description: string
  readonly chars: number
}

interface CatalogEntry extends AdvertisedSkill {
  readonly name: string
  readonly start: number
  readonly end: number
}

interface Catalog {
  readonly skills: readonly CatalogEntry[]
  readonly blockChars: number
  replace(system: unknown, selected: ReadonlySet<string>): number | undefined
}

const OPEN = "<available_skills>"
const CLOSE = "</available_skills>"
const SKILL_SOURCE = "core/skill-guidance"

/** Enforcement trusts only the complete, unambiguous catalog from OpenCode's instruction source. */
export function writableSkillCatalog(system: unknown, maxEntries: number): Catalog | "too-large" | undefined {
  if (!Array.isArray(system)) return undefined
  const parts: unknown[] = system
  let located: { part: object; original: string; index: number; sourceAt: number; source: string } | undefined
  for (const [index, raw] of parts.entries()) {
    if (!raw || typeof raw !== "object") continue
    const part = raw as { type?: unknown; text?: unknown; metadata?: { experimental?: { instructions?: unknown } } }
    if (part.type !== "text" || typeof part.text !== "string") continue
    const instructions = part.metadata?.experimental?.instructions
    if (!Array.isArray(instructions)) continue
    const sources = instructions as ReadonlyArray<{ key?: unknown; text?: unknown } | null>
    const matches = sources.filter((item) => item?.key === SKILL_SOURCE)
    if (matches.length === 0) continue
    const source = matches[0]?.text
    if (located || matches.length !== 1 || typeof source !== "string") return undefined
    if (source.length > MAX_BLOCK_CHARS) return "too-large"
    const sourceAt = part.text.indexOf(source)
    if (sourceAt < 0 || part.text.indexOf(source, sourceAt + 1) >= 0) return undefined
    if (sources.some((item) => item?.key !== SKILL_SOURCE && typeof item?.text === "string" && item.text.includes(source))) return undefined
    located = { part, original: part.text, index, sourceAt, source }
  }
  if (!located) return undefined

  const { part, original, index, sourceAt, source } = located
  const open = source.indexOf(OPEN)
  const close = source.indexOf(CLOSE)
  if (open < 0 || close < open || source.indexOf(OPEN, open + 1) >= 0 || source.indexOf(CLOSE, close + 1) >= 0) return undefined
  const inside = source.slice(open + OPEN.length, close)
  const element = /\s*(<skill>\s*(?:<id>([^<]+)<\/id>\s*)?<name>([^<]+)<\/name>\s*<description>([^<]*)<\/description>\s*<\/skill>)/y
  const base = sourceAt + open + OPEN.length
  const skills: CatalogEntry[] = []
  const seen = new Set<string>()
  let cursor = 0
  while (cursor < inside.length) {
    element.lastIndex = cursor
    const match = element.exec(inside)
    if (!match) {
      if (inside.slice(cursor).trim() !== "") return undefined
      break
    }
    const name = decodeSkillText(match[3]!).trim()
    const id = decodeSkillText(match[2] ?? match[3]!).trim()
    if (skills.length >= maxEntries) return "too-large"
    if (name === "" || name.length > 128 || /[\r\n]/.test(name) || !SKILL_ID.test(id) || seen.has(id)) return undefined
    seen.add(id)
    const end = base + element.lastIndex
    const chars = match[1]!.length
    skills.push({ id, name, description: decodeSkillText(match[4]!).trim(), chars, start: end - chars, end })
    cursor = element.lastIndex
  }

  return {
    skills,
    blockChars: close + CLOSE.length - open,
    replace(currentSystem: unknown, selected: ReadonlySet<string>) {
      if (currentSystem !== parts || parts[index] !== part || (part as { text: string }).text !== original) return undefined
      let cursor = 0
      let next = ""
      for (const skill of skills) {
        if (selected.has(skill.id)) continue
        next += original.slice(cursor, skill.start)
        cursor = skill.end
      }
      if (cursor === 0) return 0
      next += original.slice(cursor)
      parts[index] = { ...part, text: next }
      return original.length - next.length
    },
  }
}

/** Preserve direct mentions and literal names; keep the existing `@id` syntax as well. */
export function skillNamesIn(request: string, skills: readonly CatalogEntry[], attached: ReadonlySet<string>): Set<string> {
  const words = request.toLowerCase()
  const named = new Set<string>()
  for (const skill of skills) {
    for (const name of [skill.id.toLowerCase(), skill.name.toLowerCase()]) {
      // A final period or colon can be punctuation, but `a` must not match `a-2` or `a.other`.
      const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      if (attached.has(name) || new RegExp(`(?:^|[^a-z0-9_.:-])${literal}(?![a-z0-9_-]|[.:][a-z0-9])`).test(words)) named.add(skill.id)
    }
  }
  return named
}
