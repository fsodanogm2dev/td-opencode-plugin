/**
 * Routes of the TD-Plugin service. Transport-free: `handle` takes a parsed request and returns a status and
 * JSON body, so tests need no sockets.
 *
 * Every route needs the bearer token.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { join } from "node:path"
import { parsePanelJevSettings } from "../../src/jev/panel-settings.ts"
import { JEV_SETTINGS_MAX_BYTES } from "../../src/jev/panel-settings-store.ts"
import { ApiError } from "./contract.ts"
import type { JevSettingsService } from "./jev-settings.ts"
import { JevDataLocationError, type JevSummaryReader } from "./jev-summary.ts"
import type { Runtime } from "./ports.ts"

export const MAX_BODY_BYTES = 64 * 1024

export interface AppRequest {
  readonly method: string
  /** Path and query, as received. */
  readonly url: string
  /** Header names in lower case. */
  readonly headers: Readonly<Record<string, string | undefined>>
  /** Raw body text, or `null` when none was read. */
  readonly body: string | null
}

export interface AppResponse {
  readonly status: number
  readonly body: unknown
}

export interface AppOptions {
  readonly runtime: Runtime
  readonly root: string
  readonly token: string
  readonly jevSummary?: JevSummaryReader
  readonly jevSettings?: JevSettingsService
  /** A new request ID: 22 base64url characters. Tests replace it. */
  readonly requestId?: () => string
  readonly log?: (code: string) => void
}

export interface App {
  handle(request: AppRequest): Promise<AppResponse>
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest()
}

function authorized(header: string | undefined, token: string): boolean {
  const supplied = header !== undefined && header.startsWith("Bearer ") ? header.slice(7) : ""
  // Digests have equal length, so the comparison does not leak the token length.
  const ok = timingSafeEqual(digest(supplied), digest(token))
  return ok && supplied.length > 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function failure(error: ApiError): AppResponse {
  return { status: error.status, body: { ok: false, error: { code: error.code, message: error.message } } }
}

function parseJsonObject(body: string): Record<string, unknown> {
  if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) throw new ApiError("PAYLOAD_TOO_LARGE")
  let json: unknown
  try {
    json = JSON.parse(body)
  } catch {
    throw new ApiError("INVALID_JSON")
  }
  if (!isRecord(json)) throw new ApiError("INVALID_REQUEST")
  return json
}

function onlyKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(record)) if (!allowed.includes(key)) throw new ApiError("INVALID_REQUEST")
}

/** Manual model check request: the file that the plugin polls. Contract: `src/fuelix/manual-check.ts`. */
const MODEL_CHECK_VERSION = 1

function newRequestId(): string {
  return randomBytes(16).toString("base64url")
}

export function createApp(options: AppOptions): App {
  const { runtime, root, token } = options

  /**
   * Writes `<root>/requests/model-check.json` atomically (temporary file, then rename). The plugin polls the file.
   * The route holds no state: a new request replaces the previous file.
   */
  async function requestModelCheck(body: string | null): Promise<AppResponse> {
    if (body !== null && body.trim() !== "") onlyKeys(parseJsonObject(body), [])
    const requestId = (options.requestId ?? newRequestId)()
    const requestedAt = new Date(runtime.now()).toISOString()
    const text = JSON.stringify({ version: MODEL_CHECK_VERSION, requestId, requestedAt })
    const dir = join(root, "requests")
    const target = join(dir, "model-check.json")
    const temporary = join(dir, `.model-check.${runtime.token()}.tmp`)
    try {
      await runtime.fs.mkdirp(dir, 0o700)
      try {
        await runtime.fs.writeNew(temporary, text, 0o600)
        await runtime.fs.rename(temporary, target)
      } catch (error) {
        await runtime.fs.removeFile(temporary).catch(() => {})
        throw error
      }
    } catch {
      throw new ApiError("MODEL_CHECK_REQUEST_FAILED")
    }
    return { status: 202, body: { ok: true, data: { requestId, requestedAt } } }
  }

  async function route(request: AppRequest, url: URL): Promise<AppResponse> {
    const { pathname } = url
    const method = request.method.toUpperCase()
    const allowed = (...methods: string[]): void => {
      if (!methods.includes(method)) throw new ApiError("METHOD_NOT_ALLOWED")
    }
    if (pathname === "/health") {
      allowed("GET")
      return { status: 200, body: { ok: true } }
    }
    if (pathname === "/model-check") {
      allowed("POST")
      return requestModelCheck(request.body)
    }
    if (pathname === "/jev-settings") {
      allowed("GET", "POST")
      if (url.search || url.hash) throw new ApiError("INVALID_REQUEST")
      if (method === "GET") {
        if (request.body !== null || request.headers["transfer-encoding"] !== undefined ||
            (request.headers["content-length"] !== undefined && request.headers["content-length"] !== "0")) {
          throw new ApiError("INVALID_REQUEST")
        }
        if (!options.jevSettings) throw new ApiError("JEV_SETTINGS_LOCATION_UNSUPPORTED")
        return { status: 200, body: { ok: true, data: await options.jevSettings.read() } }
      }
      const contentType = request.headers["content-type"]
      if (request.body === null ||
          (contentType !== undefined && contentType.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")) {
        throw new ApiError("INVALID_REQUEST")
      }
      if (Buffer.byteLength(request.body, "utf8") > JEV_SETTINGS_MAX_BYTES) throw new ApiError("JEV_SETTINGS_PAYLOAD_TOO_LARGE")
      const parsed = parseJsonObject(request.body)
      const settings = parsePanelJevSettings(parsed)
      // Accepted values are fixed strings. Counting JSON member names also rejects duplicated names.
      if (!settings || request.body.match(/"(?:[^"\\]|\\.)*"\s*:/gu)?.length !== Object.keys(settings).length) {
        throw new ApiError("INVALID_REQUEST")
      }
      if (!options.jevSettings) throw new ApiError("JEV_SETTINGS_LOCATION_UNSUPPORTED")
      return { status: 202, body: { ok: true, data: await options.jevSettings.save(settings) } }
    }
    if (pathname === "/jev-summary") {
      allowed("GET")
      if (url.search || url.hash || request.body !== null ||
          request.headers["transfer-encoding"] !== undefined ||
          (request.headers["content-length"] !== undefined && request.headers["content-length"] !== "0")) {
        throw new ApiError("INVALID_REQUEST")
      }
      try {
        if (!options.jevSummary) throw new JevDataLocationError()
        return { status: 200, body: { ok: true, data: await options.jevSummary() } }
      } catch (error) {
        throw new ApiError(error instanceof JevDataLocationError ? "JEV_DATA_LOCATION_UNSUPPORTED" : "JEV_READ_FAILED")
      }
    }
    throw new ApiError("NOT_FOUND")
  }

  return {
    async handle(request) {
      try {
        if (!authorized(request.headers.authorization, token)) throw new ApiError("UNAUTHORIZED")
        let url: URL
        try {
          url = new URL(request.url, "http://127.0.0.1")
        } catch {
          throw new ApiError("INVALID_REQUEST")
        }
        return await route(request, url)
      } catch (error) {
        if (error instanceof ApiError) {
          if (error.status >= 500) options.log?.(error.code)
          return failure(error)
        }
        options.log?.("INTERNAL_ERROR")
        return failure(new ApiError("INTERNAL_ERROR"))
      }
    },
  }
}
