import { randomBytes } from "node:crypto"
import { constants, type Stats } from "node:fs"
import { lstat, mkdir, open, opendir, rename, unlink } from "node:fs/promises"
import { homedir, userInfo } from "node:os"
import { isAbsolute, join, parse, resolve, sep } from "node:path"
import { exactRecord, PANEL_JEV_OFF, parsePanelJevSettings, type PanelJevSettings } from "./panel-settings.ts"
import type { Env } from "./types.ts"

const SETTINGS = "jev-settings.json"
const RUNTIME = "jev-settings-runtime"
export const JEV_SETTINGS_MAX_BYTES = 512
export const JEV_SETTINGS_POLL_MS = 1_000
export const JEV_SETTINGS_HEARTBEAT_MS = 4_000
const LEASE_MS = 15_000
const STALE_MS = 60_000
const MAX_ENTRIES = 256
const ID = /^[0-9a-f]{32}$/
const LEASE_FILE = /^([0-9a-f]{32})\.json$/
const TEMP_FILE = /^\.jev-settings-[0-9a-f]{32}\.tmp$/
const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY, O_CREAT, O_EXCL } = constants
const utf8 = new TextDecoder("utf-8", { fatal: true })

export class JevSettingsLocationError extends Error {}
export interface JevSettingsSnapshot {
  readonly revision: string
  readonly settings: PanelJevSettings
}
export interface JevSettingsLease {
  /** `null` means a compatible plugin is alive but has not installed the desired revision. */
  readonly revision: string | null
  readonly source: "panel" | "explicit"
}
export interface JevSettingsStore {
  read(): Promise<JevSettingsSnapshot>
  save(settings: PanelJevSettings): Promise<JevSettingsSnapshot>
  leases(): Promise<readonly JevSettingsLease[]>
  publish(id: string, state: JevSettingsLease): Promise<void>
  remove(id: string): Promise<void>
}

const DEFAULT = Object.freeze({ revision: "default", settings: PANEL_JEV_OFF })
export const newJevSettingsId = () => randomBytes(16).toString("hex")

/** Do not enroll isolated OpenCode processes or a host running with an overridden home or XDG root. */
export function supportedJevSettingsHome(home: string, accountHome: string, env: Env): boolean {
  if (!isAbsolute(home) || home.includes("\0") || resolve(home) !== home || home === parse(home).root || home !== accountHome) return false
  const defaults = {
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
  }
  return Object.entries(defaults).every(([key, path]) => !env[key] || env[key] === path)
}

export function hostJevSettingsStore(env: Env = process.env): JevSettingsStore {
  const home = homedir()
  try {
    const account = userInfo()
    if (process.getuid?.() !== account.uid || !supportedJevSettingsHome(home, account.homedir, env)) throw new Error()
    return createJevSettingsStore({ home, uid: account.uid })
  } catch {
    throw new JevSettingsLocationError()
  }
}

const realFs = { lstat, mkdir, open, opendir, rename, unlink }
interface StoreDeps {
  readonly home: string
  readonly uid: number
  readonly fs?: typeof realFs
  readonly now?: () => number
  readonly id?: () => string
  readonly pid?: number
  readonly isAlive?: (pid: number) => boolean
}

const errno = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code
const unsafe = () => new Error("Unsafe Jev settings storage")
const same = (a: Stats, b: Stats): boolean => a.ino === b.ino && a.dev === b.dev
const unchanged = (a: Stats, b: Stats): boolean => same(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
const validPid = (pid: unknown): pid is number => typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fff_ffff
function processExists(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

export function createJevSettingsStore({
  home, uid, fs = realFs, now = Date.now, id = newJevSettingsId, pid = process.pid, isAlive = processExists,
}: StoreDeps): JevSettingsStore {
  if (!supportedJevSettingsHome(home, home, {}) || !Number.isSafeInteger(uid) || uid < 0 || !O_NOFOLLOW || !O_NONBLOCK) {
    throw new JevSettingsLocationError()
  }
  const root = join(home, ".td-opencode-plugin")
  const runtime = join(root, RUNTIME)

  const statIfPresent = async (path: string): Promise<Stats | undefined> => {
    try { return await fs.lstat(path) } catch (error) {
      if (errno(error) !== "ENOENT") throw error
    }
  }
  const checkFile = (stat: Stats): Stats => {
    if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o7177) !== 0 || stat.size > JEV_SETTINGS_MAX_BYTES) throw unsafe()
    return stat
  }
  // Walk top down. Once checked, another UID cannot rename a component in a trusted parent.
  // Recheck identity before use to catch concurrent replacement by the owner too.
  async function directories(directory: string, make: boolean): Promise<Array<readonly [string, Stats]> | undefined> {
    let path = parse(directory).root
    const paths = [path, ...directory.slice(path.length).split(sep).map((part) => (path = join(path, part)))]
    const checked: Array<readonly [string, Stats]> = []
    for (const current of paths) {
      const privateDir = current === root || current === runtime
      let stat = await statIfPresent(current)
      if (!stat && make && privateDir) {
        try { await fs.mkdir(current, { mode: 0o700 }) } catch (error) {
          if (errno(error) !== "EEXIST") throw error
        }
        stat = await fs.lstat(current)
      }
      if (!stat && privateDir) return undefined
      if (!stat || !stat.isDirectory() || (privateDir
        ? stat.uid !== uid || (stat.mode & 0o7077) !== 0
        : (stat.uid !== uid && stat.uid !== 0) || (current === home && stat.uid !== uid) ||
          ((stat.mode & 0o022) !== 0 && !(stat.uid === 0 && (stat.mode & 0o1000) !== 0)))) throw unsafe()
      checked.push([current, stat])
    }
    return checked
  }
  async function confirm(dirs: NonNullable<Awaited<ReturnType<typeof directories>>>): Promise<void> {
    for (const [path, before] of dirs) {
      const after = await fs.lstat(path)
      if (!same(before, after) || after.mode !== before.mode || after.uid !== before.uid) throw unsafe()
    }
  }

  async function readChecked(path: string, dirs: NonNullable<Awaited<ReturnType<typeof directories>>>): Promise<unknown> {
    // Atomic replacement between lstat and open is normal; retry before reporting unavailable.
    for (let attempt = 0; attempt < 4; attempt++) {
      const before = await statIfPresent(path)
      if (!before) { await confirm(dirs); return undefined }
      checkFile(before)
      let file: Awaited<ReturnType<typeof open>>
      try { file = await fs.open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) } catch (error) {
        if (errno(error) === "ENOENT") continue
        throw error
      }
      try {
        const opened = await file.stat()
        if (opened.nlink === 0) continue // A writer retired this inode after open.
        checkFile(opened)
        if (!unchanged(before, opened)) continue
        await confirm(dirs)
        const buffer = Buffer.alloc(JEV_SETTINGS_MAX_BYTES + 1)
        let length = 0
        while (length < buffer.length) {
          const { bytesRead } = await file.read(buffer, length, buffer.length - length, length)
          if (bytesRead === 0) break
          length += bytesRead
        }
        const after = await file.stat()
        if (after.nlink === 0) continue
        checkFile(after)
        if (!unchanged(opened, after) || length !== opened.size) continue
        await confirm(dirs)
        return JSON.parse(utf8.decode(buffer.subarray(0, length))) as unknown
      } finally {
        await file.close()
      }
    }
    throw unsafe()
  }

  async function write(directory: string, name: string, data: unknown, durable: boolean): Promise<void> {
    const dirs = await directories(directory, true)
    if (!dirs) throw unsafe()
    const target = join(directory, name)
    const nonce = id()
    if (!ID.test(nonce)) throw unsafe()
    const temp = join(directory, `.jev-settings-${nonce}.tmp`)
    let created = false
    try {
      const file = await fs.open(temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
      created = true
      try {
        checkFile(await file.stat())
        await file.writeFile(JSON.stringify(data), "utf8")
        if (durable) await file.sync()
      } finally {
        await file.close()
      }
      const existing = await statIfPresent(target)
      if (existing) checkFile(existing)
      await confirm(dirs)
      await fs.rename(temp, target)
      created = false
    } finally {
      if (created) await confirm(dirs).then(() => fs.unlink(temp)).catch(() => undefined)
    }
  }

  const leasePath = (leaseId: string): string => {
    if (!ID.test(leaseId)) throw unsafe()
    return `${leaseId}.json`
  }

  return {
    async read() {
      const dirs = await directories(root, false)
      if (!dirs) return DEFAULT
      const value = await readChecked(join(root, SETTINGS), dirs)
      if (value === undefined) return DEFAULT
      if (!exactRecord(value, ["version", "revision", "settings"]) || value.version !== 1 ||
          typeof value.revision !== "string" || !ID.test(value.revision)) throw unsafe()
      const settings = parsePanelJevSettings(value.settings)
      if (!settings) throw unsafe()
      return { revision: value.revision, settings }
    },
    async save(value) {
      const settings = parsePanelJevSettings(value)
      const revision = id()
      if (!settings || !ID.test(revision)) throw unsafe()
      const snapshot = { revision, settings }
      await write(root, SETTINGS, { version: 1, ...snapshot }, true)
      return snapshot
    },
    async leases() {
      const dirs = await directories(runtime, false)
      if (!dirs) return []
      const directory = await fs.opendir(runtime)
      try {
        await confirm(dirs)
        const leases: JevSettingsLease[] = []
        const time = now()
        for (let count = 0;;) {
          const entry = await directory.read()
          if (!entry) break
          if (!LEASE_FILE.test(entry.name) && !TEMP_FILE.test(entry.name)) continue
          if (count++ >= MAX_ENTRIES) throw unsafe()
          const path = join(runtime, entry.name)
          const stat = await statIfPresent(path)
          if (!stat) continue
          checkFile(stat)
          // A crash can leave a marker or temp file. A live publisher renews its lease by atomic replacement.
          if (time - stat.mtimeMs > STALE_MS) {
            await confirm(dirs)
            const current = await statIfPresent(path)
            if (current && unchanged(stat, checkFile(current))) {
              await fs.unlink(path).catch((error: unknown) => { if (errno(error) !== "ENOENT") throw error })
            }
            continue
          }
          if (!LEASE_FILE.test(entry.name)) continue
          const value = await readChecked(path, dirs)
          if (value === undefined) continue
          if (!exactRecord(value, ["version", "at", "pid", "revision", "source"]) || value.version !== 1 || !validPid(value.pid) ||
              !Number.isSafeInteger(value.at) || typeof value.at !== "number" ||
              !(value.source === "explicit" && value.revision === null || value.source === "panel" &&
                (value.revision === null || value.revision === "default" || typeof value.revision === "string" && ID.test(value.revision)))) throw unsafe()
          if (value.at <= time && time - value.at < LEASE_MS && isAlive(value.pid)) {
            leases.push({ revision: value.revision, source: value.source } as JevSettingsLease)
          }
        }
        await confirm(dirs)
        return leases
      } finally {
        await directory.close()
      }
    },
    publish: (leaseId, state) => write(runtime, leasePath(leaseId), { version: 1, ...state, at: now(), pid }, false),
    async remove(leaseId) {
      const path = join(runtime, leasePath(leaseId))
      const dirs = await directories(runtime, false)
      if (!dirs) return
      const stat = await statIfPresent(path)
      if (!stat) return
      checkFile(stat)
      await confirm(dirs)
      await fs.unlink(path).catch((error: unknown) => { if (errno(error) !== "ENOENT") throw error })
    },
  }
}
