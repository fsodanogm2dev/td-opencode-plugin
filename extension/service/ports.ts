/**
 * Injectable boundaries: file system, clock, and random tokens.
 * Tests replace them. The Node implementations use only `node:` built-ins.
 */
import { randomBytes } from "node:crypto"
import { constants, promises as fsp } from "node:fs"

export interface FsPort {
  /** Create a new file (fails when it exists), write, fsync, close. */
  writeNew(path: string, text: string, mode: number): Promise<void>
  mkdirp(path: string, mode: number): Promise<void>
  /** Atomic replace, so the target always has complete content. */
  rename(from: string, to: string): Promise<void>
  removeFile(path: string): Promise<void>
}

export interface Runtime {
  fs: FsPort
  now: () => number
  /** A new random token for temporary file names. */
  token: () => string
}

export const nodeFs: FsPort = {
  async writeNew(path, text, mode) {
    const handle = await fsp.open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode)
    try {
      await handle.writeFile(text, "utf8")
      await handle.sync()
    } finally {
      await handle.close()
    }
  },
  async mkdirp(path, mode) {
    await fsp.mkdir(path, { recursive: true, mode })
  },
  async rename(from, to) {
    await fsp.rename(from, to)
  },
  async removeFile(path) {
    await fsp.rm(path, { force: true })
  },
}

export function nodeRuntime(): Runtime {
  return {
    fs: nodeFs,
    now: () => Date.now(),
    token: () => randomBytes(12).toString("hex"),
  }
}
