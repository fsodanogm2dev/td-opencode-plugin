// service/main.ts
import { homedir } from "node:os";
import { join as join3 } from "node:path";

// service/app.ts
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join as join2 } from "node:path";

// service/contract.ts
var MESSAGES = {
  UNAUTHORIZED: "The request has no valid service token.",
  NOT_FOUND: "No such route.",
  METHOD_NOT_ALLOWED: "This route does not accept that method.",
  PAYLOAD_TOO_LARGE: "The request body is larger than 64 KiB.",
  INVALID_JSON: "The request body is not valid JSON.",
  INVALID_REQUEST: "The request is not valid.",
  MODEL_CHECK_REQUEST_FAILED: "The model check request could not be written.",
  JEV_DATA_LOCATION_UNSUPPORTED: "The default private Jev data location is not available on this host.",
  JEV_READ_FAILED: "The Jev savings could not be read.",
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
  JEV_DATA_LOCATION_UNSUPPORTED: 422,
  JEV_READ_FAILED: 503,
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

// service/jev-summary.ts
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { isAbsolute, join, parse, resolve, sep } from "node:path";
var JEV_FILE_LIMIT = 5 * 1024 * 1024;
var MAX_ROW_BYTES = 2048;
var MAX_ROW_COUNT = 1e9;
var FILES = ["telemetry.jsonl.1", "telemetry.jsonl"];
var utf8 = new TextDecoder("utf-8", { fatal: true });

class JevDataLocationError extends Error {
}

class SnapshotChanged extends Error {
}
var empty = () => ({
  testCompression: { appliedEvents: 0, estimatedSavedTokens: 0 },
  skillPruning: { appliedEvents: 0, estimatedSavedTokens: 0 },
  incomplete: false
});
function count(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_ROW_COUNT;
}
function addRows(bytes, totals) {
  for (let start = 0;start < bytes.length; ) {
    const end = bytes.indexOf(10, start);
    if (end === -1) {
      totals.incomplete = true;
      break;
    }
    const rowBytes = bytes.subarray(start, end);
    start = end + 1;
    if (rowBytes.length >= MAX_ROW_BYTES) {
      totals.incomplete = true;
      continue;
    }
    let source;
    try {
      source = JSON.parse(utf8.decode(rowBytes));
    } catch {
      totals.incomplete = true;
      continue;
    }
    if (!source || typeof source !== "object" || Array.isArray(source)) {
      totals.incomplete = true;
      continue;
    }
    const row = source;
    const { point, mode, applied, inputChars, outputChars, estimatedSavedTokens } = row;
    if (mode !== "enforce" || applied !== true || point !== "testCompression" && point !== "skillPruning")
      continue;
    if (!count(inputChars) || !count(outputChars) || inputChars <= outputChars || !count(estimatedSavedTokens) || estimatedSavedTokens !== Math.round((inputChars - outputChars) / 4)) {
      totals.incomplete = true;
      continue;
    }
    totals[point].appliedEvents += 1;
    totals[point].estimatedSavedTokens += estimatedSavedTokens;
  }
}
async function statIfPresent(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT")
      return;
    throw error;
  }
}
function sameFile(a, b) {
  if (!a || !b)
    return a === b;
  return a.dev === b.dev && a.ino === b.ino;
}
function checkedFile(stat, uid) {
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid || (stat.mode & 3711) !== 0 || stat.size > JEV_FILE_LIMIT)) {
    throw new Error("Unsafe Jev telemetry file");
  }
  return stat;
}
function ancestorPaths(root) {
  const base = parse(root).root;
  const paths = [base];
  for (const segment of root.slice(base.length).split(sep))
    paths.push(join(paths.at(-1), segment));
  return paths;
}
async function directories(paths, uid) {
  const owners = [];
  for (const [i, path] of paths.entries()) {
    const stat = await statIfPresent(path);
    if (!stat)
      return;
    const sticky = stat.uid === 0 && (stat.mode & 512) !== 0;
    const root = i === paths.length - 1;
    if (!stat.isDirectory() || (root ? stat.uid !== uid || (stat.mode & 3647) !== 0 : stat.uid !== uid && stat.uid !== 0 || (stat.mode & 18) !== 0 && !sticky)) {
      throw new Error("Unsafe Jev telemetry directory");
    }
    owners.push(stat);
  }
  return owners;
}
async function readFile(path, expected, uid, checkDirectories, totals) {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT")
      throw new SnapshotChanged;
    throw error;
  }
  try {
    const before = await handle.stat();
    if (!sameFile(expected, before) || before.nlink === 0 || before.size < expected.size)
      throw new SnapshotChanged;
    checkedFile(before, uid);
    await checkDirectories();
    const bytes = Buffer.alloc(before.size);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (bytesRead === 0)
        throw new SnapshotChanged;
      length += bytesRead;
    }
    const after = await handle.stat();
    if (after.nlink === 0 || after.size < before.size || after.size === before.size && after.mtimeMs !== before.mtimeMs) {
      throw new SnapshotChanged;
    }
    checkedFile(after, uid);
    addRows(bytes, totals);
  } finally {
    await handle.close();
  }
}
async function scan(paths, root, uid) {
  const totals = empty();
  const dirs = await directories(paths, uid);
  if (!dirs)
    return totals;
  const checkDirectories = async () => {
    const after2 = await directories(paths, uid);
    if (!after2 || !dirs.every((before2, i) => sameFile(before2, after2[i])))
      throw new SnapshotChanged;
  };
  const names = FILES.map((name) => join(root, name));
  const snapshot = () => Promise.all(names.map(async (name) => checkedFile(await statIfPresent(name), uid)));
  const before = await snapshot();
  if (before[0] && sameFile(before[0], before[1]))
    throw new SnapshotChanged;
  for (const [i, name] of names.entries()) {
    const expected = before[i];
    if (expected)
      await readFile(name, expected, uid, checkDirectories, totals);
  }
  await checkDirectories();
  const after = await snapshot();
  if (!before.every((entry, i) => sameFile(entry, after[i]) && (!entry || after[i].size >= entry.size))) {
    throw new SnapshotChanged;
  }
  return totals;
}
function createJevSummaryReader(home, xdgDataHome, now = Date.now) {
  const defaultData = join(home, ".local", "share");
  const defaultRoot = join(defaultData, "td-opencode-plugin", "jev");
  const paths = ancestorPaths(defaultRoot);
  let inFlight = null;
  const read = async () => {
    if (xdgDataHome && !xdgDataHome.includes("\x00") && isAbsolute(xdgDataHome) && resolve(xdgDataHome) !== defaultData) {
      throw new JevDataLocationError;
    }
    const uid = process.getuid?.();
    if (!isAbsolute(home) || home.includes("\x00") || uid === undefined || !constants.O_NOFOLLOW || !constants.O_NONBLOCK) {
      throw new JevDataLocationError;
    }
    let totals;
    try {
      totals = await scan(paths, defaultRoot, uid);
    } catch (error) {
      if (!(error instanceof SnapshotChanged))
        throw error;
      totals = await scan(paths, defaultRoot, uid);
    }
    return { updatedAt: new Date(now()).toISOString(), ...totals };
  };
  return () => inFlight ??= read().finally(() => {
    inFlight = null;
  });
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
    const dir = join2(root, "requests");
    const target = join2(dir, "model-check.json");
    const temporary = join2(dir, `.model-check.${runtime.token()}.tmp`);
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
    if (pathname === "/jev-summary") {
      allowed("GET");
      if (url.search || url.hash || request.body !== null || request.headers["transfer-encoding"] !== undefined || request.headers["content-length"] !== undefined && request.headers["content-length"] !== "0") {
        throw new ApiError("INVALID_REQUEST");
      }
      try {
        if (!options.jevSummary)
          throw new JevDataLocationError;
        return { status: 200, body: { ok: true, data: await options.jevSummary() } };
      } catch (error) {
        throw new ApiError(error instanceof JevDataLocationError ? "JEV_DATA_LOCATION_UNSUPPORTED" : "JEV_READ_FAILED");
      }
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
  return new Promise((resolve2, reject) => {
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
    request.on("end", () => overflow ? reject(new ApiError("PAYLOAD_TOO_LARGE")) : resolve2(Buffer.concat(chunks).toString("utf8")));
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
import { constants as constants2, promises as fsp } from "node:fs";
var nodeFs = {
  async writeNew(path, text, mode) {
    const handle = await fsp.open(path, constants2.O_WRONLY | constants2.O_CREAT | constants2.O_EXCL, mode);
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
var home = homedir();
var app = createApp({
  runtime: nodeRuntime(),
  root: join3(home, ".td-opencode-plugin"),
  jevSummary: createJevSummaryReader(home, process.env.XDG_DATA_HOME),
  token,
  log: (code) => console.error(`td-plugin service: ${code}`)
});
var server = createHttpServer(app);
server.listen(port, "127.0.0.1");
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
