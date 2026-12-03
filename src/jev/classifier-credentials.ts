import { constants } from "node:fs"
import { lstat, open } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, normalize } from "node:path"
import type { Env, JevKey } from "./types.ts"

const MAX_BYTES = 16 * 1024
const FILE_NAME = "classifier-endpoint.json"
const SOURCE = "openchamber-classifier"
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK, O_DIRECTORY } = constants

type ClassifierKey = Extract<JevKey, { source: typeof SOURCE }>

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseClassifierKey(value: unknown): ClassifierKey | undefined {
  if (!record(value) || value.version !== 1 || !record(value.endpoint)) return undefined
  const { url, model, key } = value.endpoint
  if (typeof key !== "string" || key === "" || /[^\x21-\x7e]/.test(key)) return undefined
  if (typeof model !== "string" || model.trim() === "") return undefined
  // Check raw delimiters too: URL normalizes away an empty user info field and exposes empty query/fragment as "".
  if (typeof url !== "string" || !/^https?:\/\/[^/@]+(?:\/|$)/i.test(url) || /[\x00-\x20\x7f\\?#]/.test(url)) return undefined
  const endpoint = new URL(url)
  if (endpoint.username || endpoint.password) return undefined
  const loopback = endpoint.hostname === "127.0.0.1" || endpoint.hostname === "[::1]"
  if (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && loopback)) return undefined
  return { source: SOURCE, endpoint: endpoint.href, key }
}

async function hasTrustedAncestors(directory: string, uid: number): Promise<boolean> {
  // O_NOFOLLOW protects only the last component. Check ancestors top-down so no other user can swap a component
  // between validation and open. A root-owned sticky directory (such as /tmp) protects its root/user-owned children.
  let prefix = "/"
  for (const name of directory.split("/").slice(1, -1)) {
    prefix = join(prefix, name)
    const stat = await lstat(prefix)
    if (!stat.isDirectory() || (stat.uid !== uid && stat.uid !== 0)) return false
    if ((stat.mode & 0o022) !== 0 && !(stat.uid === 0 && (stat.mode & 0o1000) !== 0)) return false
  }
  return true
}

/** Read one endpoint/key pair from OpenChamber's user data. Never returns error text or tries another source. */
export async function readClassifierKey(env: Env, homeDir?: string): Promise<ClassifierKey | undefined> {
  try {
    const uid = process.getuid?.()
    if (uid === undefined || !O_NOFOLLOW || !O_NONBLOCK || !O_DIRECTORY) return undefined
    const path = env.OPENCHAMBER_DATA_DIR ?? join(homeDir ?? homedir(), ".config", "openchamber")
    if (!isAbsolute(path) || path.includes("\0") || path.split("/").some((part) => part === "." || part === "..")) return undefined
    const directory = normalize(path).replace(/\/+$/, "")
    if (!directory || !await hasTrustedAncestors(directory, uid)) return undefined
    const flags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK
    const dir = await open(directory, flags | O_DIRECTORY)
    try {
      const parent = await dir.stat({ bigint: true })
      if (!parent.isDirectory() || parent.uid !== BigInt(uid) || (parent.mode & 0o022n) !== 0n) return undefined
      const file = await open(join(directory, FILE_NAME), flags)
      try {
        const currentParent = await lstat(directory, { bigint: true })
        if (currentParent.dev !== parent.dev || currentParent.ino !== parent.ino || currentParent.mode !== parent.mode || currentParent.uid !== parent.uid) return undefined
        const before = await file.stat({ bigint: true })
        if (!before.isFile() || before.uid !== parent.uid || before.nlink !== 1n || (before.mode & 0o7177n) !== 0n || before.size > BigInt(MAX_BYTES)) return undefined
        // Cap the read even if the file grows after stat. Reject an in-place update instead of using a mixed pair.
        const buffer = Buffer.alloc(MAX_BYTES + 1)
        let length = 0
        while (length < buffer.length) {
          const { bytesRead } = await file.read(buffer, length, buffer.length - length, length)
          if (bytesRead === 0) break
          length += bytesRead
        }
        const after = await file.stat({ bigint: true })
        if (length > MAX_BYTES || BigInt(length) !== before.size || after.size !== before.size) return undefined
        if (after.nlink !== 1n || after.mode !== before.mode || after.uid !== before.uid || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) return undefined
        return parseClassifierKey(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length))))
      } finally {
        await file.close()
      }
    } finally {
      await dir.close()
    }
  } catch {
    return undefined
  }
}
