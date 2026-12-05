import { constants, type Stats } from "node:fs"
import { lstat, open, type FileHandle } from "node:fs/promises"
import { isAbsolute, join, parse, resolve, sep } from "node:path"

// Match src/jev/telemetry.ts. Only the current and previous generations are read.
export const JEV_FILE_LIMIT = 5 * 1024 * 1024
const MAX_ROW_BYTES = 2048 // Includes the newline.
const MAX_ROW_COUNT = 1e9 // Maximum value of a numeric count in a telemetry row.
const FILES = ["telemetry.jsonl.1", "telemetry.jsonl"] as const
const utf8 = new TextDecoder("utf-8", { fatal: true })

export interface JevSavings {
  appliedEvents: number
  estimatedSavedTokens: number
}

export interface JevSummary {
  updatedAt: string
  testCompression: JevSavings
  skillPruning: JevSavings
  /** At least one row was unreadable or lacked valid counts for an applied change. */
  incomplete: boolean
}

export type JevSummaryReader = () => Promise<JevSummary>

export class JevDataLocationError extends Error {}
class SnapshotChanged extends Error {}

type Breakdown = Omit<JevSummary, "updatedAt">
const empty = (): Breakdown => ({
  testCompression: { appliedEvents: 0, estimatedSavedTokens: 0 },
  skillPruning: { appliedEvents: 0, estimatedSavedTokens: 0 },
  incomplete: false,
})

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_ROW_COUNT
}

function addRows(bytes: Buffer, totals: Breakdown): void {
  for (let start = 0; start < bytes.length;) {
    const end = bytes.indexOf(10, start)
    // A writer can be appending. Only count newline-terminated rows.
    if (end === -1) {
      totals.incomplete = true
      break
    }
    const rowBytes = bytes.subarray(start, end)
    start = end + 1
    if (rowBytes.length >= MAX_ROW_BYTES) {
      totals.incomplete = true
      continue
    }
    let source: unknown
    try {
      source = JSON.parse(utf8.decode(rowBytes))
    } catch {
      totals.incomplete = true
      continue
    }
    if (!source || typeof source !== "object" || Array.isArray(source)) {
      totals.incomplete = true
      continue
    }
    const row = source as Record<string, unknown>
    const { point, mode, applied, inputChars, outputChars, estimatedSavedTokens } = row
    if (mode !== "enforce" || applied !== true || (point !== "testCompression" && point !== "skillPruning")) continue
    if (!count(inputChars) || !count(outputChars) || inputChars <= outputChars || !count(estimatedSavedTokens) ||
        estimatedSavedTokens !== Math.round((inputChars - outputChars) / 4)) {
      totals.incomplete = true
      continue
    }
    totals[point].appliedEvents += 1
    totals[point].estimatedSavedTokens += estimatedSavedTokens
  }
}

async function statIfPresent(path: string): Promise<Stats | undefined> {
  try {
    // Use lstat, not stat: never follow a symlink for a path component.
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

function sameFile(a: Stats | undefined, b: Stats | undefined): boolean {
  if (!a || !b) return a === b
  return a.dev === b.dev && a.ino === b.ino
}

function checkedFile(stat: Stats | undefined, uid: number): Stats | undefined {
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid ||
      (stat.mode & 0o7177) !== 0 || stat.size > JEV_FILE_LIMIT)) {
    throw new Error("Unsafe Jev telemetry file")
  }
  return stat
}

function ancestorPaths(root: string): string[] {
  const base = parse(root).root
  const paths = [base]
  for (const segment of root.slice(base.length).split(sep)) paths.push(join(paths.at(-1)!, segment))
  return paths
}

async function directories(paths: string[], uid: number): Promise<Stats[] | undefined> {
  const owners: Stats[] = []
  for (const [i, path] of paths.entries()) {
    const stat = await statIfPresent(path)
    if (!stat) return undefined
    // A root-owned sticky ancestor (such as /tmp) cannot let someone else replace our descendants.
    const sticky = stat.uid === 0 && (stat.mode & 0o1000) !== 0
    const root = i === paths.length - 1
    if (!stat.isDirectory() ||
        (root ? stat.uid !== uid || (stat.mode & 0o7077) !== 0
          : (stat.uid !== uid && stat.uid !== 0) || ((stat.mode & 0o022) !== 0 && !sticky))) {
      throw new Error("Unsafe Jev telemetry directory")
    }
    owners.push(stat)
  }
  return owners
}

async function readFile(
  path: string, expected: Stats, uid: number, checkDirectories: () => Promise<void>, totals: Breakdown,
): Promise<void> {
  let handle: FileHandle
  try {
    // NONBLOCK prevents a replaced file from blocking open if it becomes a FIFO.
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new SnapshotChanged()
    throw error
  }
  try {
    const before = await handle.stat()
    if (!sameFile(expected, before) || before.nlink === 0 || before.size < expected.size) throw new SnapshotChanged()
    checkedFile(before, uid)
    // The Node API cannot open a relative path from a directory descriptor. Revalidate the verified path before reading.
    await checkDirectories()
    const bytes = Buffer.alloc(before.size)
    let length = 0
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length)
      if (bytesRead === 0) throw new SnapshotChanged()
      length += bytesRead
    }
    const after = await handle.stat()
    if (after.nlink === 0 || after.size < before.size || (after.size === before.size && after.mtimeMs !== before.mtimeMs)) {
      throw new SnapshotChanged()
    }
    checkedFile(after, uid)
    addRows(bytes, totals)
  } finally {
    await handle.close()
  }
}

async function scan(paths: string[], root: string, uid: number): Promise<Breakdown> {
  const totals = empty()
  const dirs = await directories(paths, uid)
  if (!dirs) return totals
  const checkDirectories = async () => {
    const after = await directories(paths, uid)
    if (!after || !dirs.every((before, i) => sameFile(before, after[i]))) throw new SnapshotChanged()
  }
  const names = FILES.map((name) => join(root, name))
  const snapshot = () => Promise.all(names.map(async (name) => checkedFile(await statIfPresent(name), uid)))
  const before = await snapshot()
  if (before[0] && sameFile(before[0], before[1])) throw new SnapshotChanged()
  for (const [i, name] of names.entries()) {
    const expected = before[i]
    if (expected) await readFile(name, expected, uid, checkDirectories, totals)
  }
  await checkDirectories()
  const after = await snapshot()
  if (!before.every((entry, i) => sameFile(entry, after[i]) && (!entry || after[i]!.size >= entry.size))) {
    throw new SnapshotChanged()
  }
  return totals
}

/** `home` and `xdgDataHome` come from the service process, never the request. No file or directory is created. */
export function createJevSummaryReader(home: string, xdgDataHome: string | undefined, now = Date.now): JevSummaryReader {
  const defaultData = join(home, ".local", "share")
  const defaultRoot = join(defaultData, "td-opencode-plugin", "jev")
  const paths = ancestorPaths(defaultRoot)
  let inFlight: Promise<JevSummary> | null = null

  const read = async (): Promise<JevSummary> => {
    if (xdgDataHome && !xdgDataHome.includes("\0") && isAbsolute(xdgDataHome) && resolve(xdgDataHome) !== defaultData) {
      throw new JevDataLocationError()
    }
    const uid = process.getuid?.()
    if (!isAbsolute(home) || home.includes("\0") || uid === undefined || !constants.O_NOFOLLOW || !constants.O_NONBLOCK) {
      throw new JevDataLocationError()
    }
    let totals: Breakdown
    try {
      totals = await scan(paths, defaultRoot, uid)
    } catch (error) {
      // Retry one rotation or truncation. If the pair is still unstable, report unavailable instead of partial totals.
      if (!(error instanceof SnapshotChanged)) throw error
      totals = await scan(paths, defaultRoot, uid)
    }
    return { updatedAt: new Date(now()).toISOString(), ...totals }
  }

  // One bounded scan at a time even if several panels request a summary together.
  return () => inFlight ??= read().finally(() => { inFlight = null })
}
