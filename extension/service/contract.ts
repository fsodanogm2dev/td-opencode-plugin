/** Error codes of the TD-Plugin service. Each code has one fixed status and one fixed, safe message. */

export type ErrorCode =
  | "UNAUTHORIZED"
  | "NOT_FOUND"
  | "METHOD_NOT_ALLOWED"
  | "PAYLOAD_TOO_LARGE"
  | "INVALID_JSON"
  | "INVALID_REQUEST"
  | "MODEL_CHECK_REQUEST_FAILED"
  | "JEV_DATA_LOCATION_UNSUPPORTED"
  | "JEV_READ_FAILED"
  | "JEV_SETTINGS_LOCATION_UNSUPPORTED"
  | "JEV_SETTINGS_RUNTIME_UNAVAILABLE"
  | "JEV_SETTINGS_EXPLICIT_CONFIGURATION"
  | "JEV_SETTINGS_READ_FAILED"
  | "JEV_SETTINGS_WRITE_FAILED"
  | "JEV_SETTINGS_PAYLOAD_TOO_LARGE"
  | "JEV_SETTINGS_BUSY"
  | "INTERNAL_ERROR"

const MESSAGES: Record<ErrorCode, string> = {
  UNAUTHORIZED: "The request has no valid service token.",
  NOT_FOUND: "No such route.",
  METHOD_NOT_ALLOWED: "This route does not accept that method.",
  PAYLOAD_TOO_LARGE: "The request body is larger than 64 KiB.",
  INVALID_JSON: "The request body is not valid JSON.",
  INVALID_REQUEST: "The request is not valid.",
  MODEL_CHECK_REQUEST_FAILED: "The model check request could not be written.",
  JEV_DATA_LOCATION_UNSUPPORTED: "The default private Jev data location is not available on this host.",
  JEV_READ_FAILED: "The Jev savings could not be read.",
  JEV_SETTINGS_LOCATION_UNSUPPORTED: "The default Jev settings location is not available on this host.",
  JEV_SETTINGS_RUNTIME_UNAVAILABLE: "No compatible OpenCode plugin instance has reported from this host.",
  JEV_SETTINGS_EXPLICIT_CONFIGURATION: "OpenCode plugin options take precedence over the panel settings.",
  JEV_SETTINGS_READ_FAILED: "The private Jev settings could not be read.",
  JEV_SETTINGS_WRITE_FAILED: "The private Jev settings could not be saved.",
  JEV_SETTINGS_PAYLOAD_TOO_LARGE: "The Jev settings request is larger than 512 bytes.",
  JEV_SETTINGS_BUSY: "Another Jev settings write is in progress.",
  INTERNAL_ERROR: "The service failed unexpectedly.",
}

const STATUS: Record<ErrorCode, number> = {
  UNAUTHORIZED: 401,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  PAYLOAD_TOO_LARGE: 413,
  INVALID_JSON: 400,
  INVALID_REQUEST: 400,
  MODEL_CHECK_REQUEST_FAILED: 500,
  JEV_DATA_LOCATION_UNSUPPORTED: 422,
  JEV_READ_FAILED: 503,
  JEV_SETTINGS_LOCATION_UNSUPPORTED: 422,
  JEV_SETTINGS_RUNTIME_UNAVAILABLE: 503,
  JEV_SETTINGS_EXPLICIT_CONFIGURATION: 409,
  JEV_SETTINGS_READ_FAILED: 503,
  JEV_SETTINGS_WRITE_FAILED: 503,
  JEV_SETTINGS_PAYLOAD_TOO_LARGE: 413,
  JEV_SETTINGS_BUSY: 409,
  INTERNAL_ERROR: 503,
}

/** An error with a fixed code, status, and safe message. */
export class ApiError extends Error {
  readonly code: ErrorCode
  readonly status: number
  constructor(code: ErrorCode) {
    super(MESSAGES[code])
    this.name = "ApiError"
    this.code = code
    this.status = STATUS[code]
  }
}
