// service/main.ts
import { homedir } from "node:os";
import { join as join2 } from "node:path";

// service/app.ts
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";

// service/contract.ts
var MESSAGES = {
  UNAUTHORIZED: "The request has no valid service token.",
  NOT_FOUND: "No such route.",
  METHOD_NOT_ALLOWED: "This route does not accept that method.",
  PAYLOAD_TOO_LARGE: "The request body is larger than 64 KiB.",
  INVALID_JSON: "The request body is not valid JSON.",
  INVALID_REQUEST: "The request is not valid.",
  MODEL_CHECK_REQUEST_FAILED: "The model check request could not be written.",
  INTERNAL_ERROR: "The service failed unexpectedly."
};
var STATUS = {
  UNAUTHORIZED: 401,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  PAYLOAD_TOO_LARGE: 413,
  INVALID_JSON: 400,
  INVALID_REQUEST: 400,
  MODEL_CHECK_REQUEST_FAILED: 500,
  INTERNAL_ERROR: 503
};

class ApiError extends Error {
  code;
  status;
  constructor(code) {
    super(MESSAGES[code]);
    this.name = "ApiError";
    this.code = code;
    this.status = STATUS[code];
  }
}

// service/app.ts
var MAX_BODY_BYTES = 64 * 1024;
function digest(value) {
  return createHash("sha256").update(value, "utf8").digest();
}
function authorized(header, token) {
  const supplied = header !== undefined && header.startsWith("Bearer ") ? header.slice(7) : "";
  const ok = timingSafeEqual(digest(supplied), digest(token));
  return ok && supplied.length > 0;
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function failure(error) {
  return { status: error.status, body: { ok: false, error: { code: error.code, message: error.message } } };
}
function parseJsonObject(body) {
  if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES)
    throw new ApiError("PAYLOAD_TOO_LARGE");
  let json;
  try {
    json = JSON.parse(body);
  } catch {
    throw new ApiError("INVALID_JSON");
  }
  if (!isRecord(json))
    throw new ApiError("INVALID_REQUEST");
  return json;
}
function onlyKeys(record, allowed) {
  for (const key of Object.keys(record))
    if (!allowed.includes(key))
      throw new ApiError("INVALID_REQUEST");
}
var MODEL_CHECK_VERSION = 1;
function newRequestId() {
  return randomBytes(16).toString("base64url");
}
function createApp(options) {
  const { runtime, root, token } = options;
  async function requestModelCheck(body) {
    if (body !== null && body.trim() !== "")
      onlyKeys(parseJsonObject(body), []);
    const requestId = (options.requestId ?? newRequestId)();
    const requestedAt = new Date(runtime.now()).toISOString();
    const text = JSON.stringify({ version: MODEL_CHECK_VERSION, requestId, requestedAt });
    const dir = join(root, "requests");
    const target = join(dir, "model-check.json");
    const temporary = join(dir, `.model-check.${runtime.token()}.tmp`);
    try {
      await runtime.fs.mkdirp(dir, 448);
      try {
        await runtime.fs.writeNew(temporary, text, 384);
        await runtime.fs.rename(temporary, target);
      } catch (error) {
        await runtime.fs.removeFile(temporary).catch(() => {});
        throw error;
      }
    } catch {
      throw new ApiError("MODEL_CHECK_REQUEST_FAILED");
    }
    return { status: 202, body: { ok: true, data: { requestId, requestedAt } } };
  }
  async function route(request, url) {
    const { pathname } = url;
    const method = request.method.toUpperCase();
    const allowed = (...methods) => {
      if (!methods.includes(method))
        throw new ApiError("METHOD_NOT_ALLOWED");
    };
    if (pathname === "/health") {
      allowed("GET");
      return { status: 200, body: { ok: true } };
    }
    if (pathname === "/model-check") {
      allowed("POST");
      return requestModelCheck(request.body);
    }
    throw new ApiError("NOT_FOUND");
  }
  return {
    async handle(request) {
      try {
        if (!authorized(request.headers.authorization, token))
          throw new ApiError("UNAUTHORIZED");
        let url;
        try {
          url = new URL(request.url, "http://127.0.0.1");
        } catch {
          throw new ApiError("INVALID_REQUEST");
        }
        return await route(request, url);
      } catch (error) {
        if (error instanceof ApiError) {
          if (error.status >= 500)
            options.log?.(error.code);
          return failure(error);
        }
        options.log?.("INTERNAL_ERROR");
        return failure(new ApiError("INTERNAL_ERROR"));
      }
    }
  };
}

// service/http.ts
import { createServer } from "node:http";
function readBody(request) {
  return new Promise((resolve, reject) => {
    const declared = Number(request.headers["content-length"] ?? 0);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      reject(new ApiError("PAYLOAD_TOO_LARGE"));
      return;
    }
    const chunks = [];
    let size = 0;
    let overflow = false;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (overflow)
        return;
      if (size > MAX_BODY_BYTES) {
        overflow = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => overflow ? reject(new ApiError("PAYLOAD_TOO_LARGE")) : resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", () => reject(new ApiError("INVALID_REQUEST")));
  });
}
function send(response, status, body) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store"
  });
  response.end(text);
}
function createHttpServer(app) {
  const server = createServer((request, response) => {
    (async () => {
      const headers = {};
      for (const [name, value] of Object.entries(request.headers)) {
        headers[name] = Array.isArray(value) ? value[0] : value;
      }
      let body = null;
      const method = request.method ?? "GET";
      try {
        if (method === "POST" || method === "DELETE") {
          const pre = await app.handle({ method: "GET", url: "/health", headers, body: null });
          if (pre.status === 401) {
            request.resume();
            send(response, pre.status, pre.body);
            return;
          }
          body = await readBody(request);
        }
        const result = await app.handle({ method, url: request.url ?? "/", headers, body });
        send(response, result.status, result.body);
      } catch (error) {
        const api = error instanceof ApiError ? error : new ApiError("INTERNAL_ERROR");
        send(response, api.status, { ok: false, error: { code: api.code, message: api.message } });
      }
    })();
  });
  server.headersTimeout = 1e4;
  server.requestTimeout = 30000;
  return server;
}

// service/ports.ts
import { randomBytes as randomBytes2 } from "node:crypto";
import { constants, promises as fsp } from "node:fs";
var nodeFs = {
  async writeNew(path, text, mode) {
    const handle = await fsp.open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
  async mkdirp(path, mode) {
    await fsp.mkdir(path, { recursive: true, mode });
  },
  async rename(from, to) {
    await fsp.rename(from, to);
  },
  async removeFile(path) {
    await fsp.rm(path, { force: true });
  }
};
function nodeRuntime() {
  return {
    fs: nodeFs,
    now: () => Date.now(),
    token: () => randomBytes2(12).toString("hex")
  };
}

// service/main.ts
var port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
var token = process.env.OPENCHAMBER_SERVICE_TOKEN;
if (!Number.isInteger(port) || port <= 0 || port > 65535 || !token) {
  console.error("td-plugin service: OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required");
  process.exit(1);
}
var app = createApp({
  runtime: nodeRuntime(),
  root: join2(homedir(), ".td-opencode-plugin"),
  token,
  log: (code) => console.error(`td-plugin service: ${code}`)
});
var server = createHttpServer(app);
server.listen(port, "127.0.0.1");
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
