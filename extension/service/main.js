// service/main.ts
import { homedir as homedir2 } from "node:os";
import { join as join4 } from "node:path";

// ../src/jev/panel-settings-store.ts
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, rename, unlink } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { isAbsolute, join, parse, resolve, sep } from "node:path";

// ../src/jev/types.ts
function isJevCredentialSource(value) {
  return value === "typesafe" || value === "openchamber-classifier";
}

// ../src/jev/panel-settings.ts
var POINTS = ["skillPruning", "testCompression", "reasoningBudget"];
var PANEL_JEV_OFF = Object.freeze({
  credentials: "typesafe",
  skillPruning: "off",
  testCompression: "off",
  reasoningBudget: "off"
});
function exactRecord(value, keys) {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}
function parsePanelJevSettings(value) {
  if (!exactRecord(value, ["credentials", ...POINTS]))
    return;
  const { credentials, skillPruning, testCompression, reasoningBudget } = value;
  const mode = (value2) => value2 === "off" || value2 === "shadow" || value2 === "enforce";
  if (isJevCredentialSource(credentials) && mode(skillPruning) && mode(testCompression) && mode(reasoningBudget)) {
    return { credentials, skillPruning, testCompression, reasoningBudget };
  }
}

// ../src/jev/panel-settings-store.ts
var SETTINGS = "jev-settings.json";
var RUNTIME = "jev-settings-runtime";
var JEV_SETTINGS_MAX_BYTES = 512;
var LEASE_MS = 15000;
var STALE_MS = 60000;
var MAX_ENTRIES = 256;
var ID = /^[0-9a-f]{32}$/;
var LEASE_FILE = /^([0-9a-f]{32})\.json$/;
var TEMP_FILE = /^\.jev-settings-[0-9a-f]{32}\.tmp$/;
var { O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY, O_CREAT, O_EXCL } = constants;
var utf8 = new TextDecoder("utf-8", { fatal: true });

class JevSettingsLocationError extends Error {
}
var DEFAULT = Object.freeze({ revision: "default", settings: PANEL_JEV_OFF });
var newJevSettingsId = () => randomBytes(16).toString("hex");
function supportedJevSettingsHome(home, accountHome, env) {
  if (!isAbsolute(home) || home.includes("\x00") || resolve(home) !== home || home === parse(home).root || home !== accountHome)
    return false;
  const defaults = {
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache")
  };
  return Object.entries(defaults).every(([key, path]) => !env[key] || env[key] === path);
}
function hostJevSettingsStore(env = process.env) {
  const home = homedir();
  try {
    const account = userInfo();
    if (process.getuid?.() !== account.uid || !supportedJevSettingsHome(home, account.homedir, env))
      throw new Error;
    return createJevSettingsStore({ home, uid: account.uid });
  } catch {
    throw new JevSettingsLocationError;
  }
}
var realFs = { lstat, mkdir, open, opendir, rename, unlink };
var errno = (error) => error?.code;
var unsafe = () => new Error("Unsafe Jev settings storage");
var same = (a, b) => a.ino === b.ino && a.dev === b.dev;
var unchanged = (a, b) => same(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
var validPid = (pid) => typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && pid <= 2147483647;
function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function createJevSettingsStore({
  home,
  uid,
  fs = realFs,
  now = Date.now,
  id = newJevSettingsId,
  pid = process.pid,
  isAlive = processExists
}) {
  if (!supportedJevSettingsHome(home, home, {}) || !Number.isSafeInteger(uid) || uid < 0 || !O_NOFOLLOW || !O_NONBLOCK) {
    throw new JevSettingsLocationError;
  }
  const root = join(home, ".td-opencode-plugin");
  const runtime = join(root, RUNTIME);
  const statIfPresent = async (path) => {
    try {
      return await fs.lstat(path);
    } catch (error) {
      if (errno(error) !== "ENOENT")
        throw error;
    }
  };
  const checkFile = (stat) => {
    if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 3711) !== 0 || stat.size > JEV_SETTINGS_MAX_BYTES)
      throw unsafe();
    return stat;
  };
  async function directories(directory, make) {
    let path = parse(directory).root;
    const paths = [path, ...directory.slice(path.length).split(sep).map((part) => path = join(path, part))];
    const checked = [];
    for (const current of paths) {
      const privateDir = current === root || current === runtime;
      let stat = await statIfPresent(current);
      if (!stat && make && privateDir) {
        try {
          await fs.mkdir(current, { mode: 448 });
        } catch (error) {
          if (errno(error) !== "EEXIST")
            throw error;
        }
        stat = await fs.lstat(current);
      }
      if (!stat && privateDir)
        return;
      if (!stat || !stat.isDirectory() || (privateDir ? stat.uid !== uid || (stat.mode & 3647) !== 0 : stat.uid !== uid && stat.uid !== 0 || current === home && stat.uid !== uid || (stat.mode & 18) !== 0 && !(stat.uid === 0 && (stat.mode & 512) !== 0)))
        throw unsafe();
      checked.push([current, stat]);
    }
    return checked;
  }
  async function confirm(dirs) {
    for (const [path, before] of dirs) {
      const after = await fs.lstat(path);
      if (!same(before, after) || after.mode !== before.mode || after.uid !== before.uid)
        throw unsafe();
    }
  }
  async function readChecked(path, dirs) {
    for (let attempt = 0;attempt < 2; attempt++) {
      const before = await statIfPresent(path);
      if (!before) {
        await confirm(dirs);
        return;
      }
      checkFile(before);
      let file;
      try {
        file = await fs.open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      } catch (error) {
        if (errno(error) === "ENOENT")
          continue;
        throw error;
      }
      try {
        const opened = await file.stat();
        if (opened.nlink === 0)
          continue;
        checkFile(opened);
        if (!unchanged(before, opened))
          continue;
        await confirm(dirs);
        const buffer = Buffer.alloc(JEV_SETTINGS_MAX_BYTES + 1);
        let length = 0;
        while (length < buffer.length) {
          const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
          if (bytesRead === 0)
            break;
          length += bytesRead;
        }
        const after = await file.stat();
        if (after.nlink === 0)
          continue;
        checkFile(after);
        if (!unchanged(opened, after) || length !== opened.size)
          continue;
        await confirm(dirs);
        return JSON.parse(utf8.decode(buffer.subarray(0, length)));
      } finally {
        await file.close();
      }
    }
    throw unsafe();
  }
  async function write(directory, name, data, durable) {
    const dirs = await directories(directory, true);
    if (!dirs)
      throw unsafe();
    const target = join(directory, name);
    const nonce = id();
    if (!ID.test(nonce))
      throw unsafe();
    const temp = join(directory, `.jev-settings-${nonce}.tmp`);
    let created = false;
    try {
      const file = await fs.open(temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 384);
      created = true;
      try {
        checkFile(await file.stat());
        await file.writeFile(JSON.stringify(data), "utf8");
        if (durable)
          await file.sync();
      } finally {
        await file.close();
      }
      const existing = await statIfPresent(target);
      if (existing)
        checkFile(existing);
      await confirm(dirs);
      await fs.rename(temp, target);
      created = false;
    } finally {
      if (created)
        await confirm(dirs).then(() => fs.unlink(temp)).catch(() => {
          return;
        });
    }
  }
  const leasePath = (leaseId) => {
    if (!ID.test(leaseId))
      throw unsafe();
    return `${leaseId}.json`;
  };
  return {
    async read() {
      const dirs = await directories(root, false);
      if (!dirs)
        return DEFAULT;
      const value = await readChecked(join(root, SETTINGS), dirs);
      if (value === undefined)
        return DEFAULT;
      if (!exactRecord(value, ["version", "revision", "settings"]) || value.version !== 1 || typeof value.revision !== "string" || !ID.test(value.revision))
        throw unsafe();
      const settings = parsePanelJevSettings(value.settings);
      if (!settings)
        throw unsafe();
      return { revision: value.revision, settings };
    },
    async save(value) {
      const settings = parsePanelJevSettings(value);
      const revision = id();
      if (!settings || !ID.test(revision))
        throw unsafe();
      const snapshot = { revision, settings };
      await write(root, SETTINGS, { version: 1, ...snapshot }, true);
      return snapshot;
    },
    async leases() {
      const dirs = await directories(runtime, false);
      if (!dirs)
        return [];
      const directory = await fs.opendir(runtime);
      try {
        await confirm(dirs);
        const leases = [];
        const time = now();
        for (let count = 0;; count++) {
          const entry = await directory.read();
          if (!entry)
            break;
          if (count >= MAX_ENTRIES)
            throw unsafe();
          if (!LEASE_FILE.test(entry.name) && !TEMP_FILE.test(entry.name))
            continue;
          const path = join(runtime, entry.name);
          const stat = await statIfPresent(path);
          if (!stat)
            continue;
          checkFile(stat);
          if (time - stat.mtimeMs > STALE_MS) {
            await confirm(dirs);
            const current = await statIfPresent(path);
            if (current && unchanged(stat, checkFile(current))) {
              await fs.unlink(path).catch((error) => {
                if (errno(error) !== "ENOENT")
                  throw error;
              });
            }
            continue;
          }
          if (!LEASE_FILE.test(entry.name))
            continue;
          const value = await readChecked(path, dirs);
          if (value === undefined)
            continue;
          if (!exactRecord(value, ["version", "at", "pid", "revision", "source"]) || value.version !== 1 || !validPid(value.pid) || !Number.isSafeInteger(value.at) || typeof value.at !== "number" || !(value.source === "explicit" && value.revision === null || value.source === "panel" && (value.revision === null || value.revision === "default" || typeof value.revision === "string" && ID.test(value.revision))))
            throw unsafe();
          if (value.at <= time && time - value.at < LEASE_MS && isAlive(value.pid)) {
            leases.push({ revision: value.revision, source: value.source });
          }
        }
        await confirm(dirs);
        return leases;
      } finally {
        await directory.close();
      }
    },
    publish: (leaseId, state) => write(runtime, leasePath(leaseId), { version: 1, ...state, at: now(), pid }, false),
    async remove(leaseId) {
      const path = join(runtime, leasePath(leaseId));
      const dirs = await directories(runtime, false);
      if (!dirs)
        return;
      const stat = await statIfPresent(path);
      if (!stat)
        return;
      checkFile(stat);
      await confirm(dirs);
      await fs.unlink(path).catch((error) => {
        if (errno(error) !== "ENOENT")
          throw error;
      });
    }
  };
}

// service/app.ts
import { createHash, randomBytes as randomBytes2, timingSafeEqual } from "node:crypto";
import { join as join3 } from "node:path";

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
  JEV_SETTINGS_LOCATION_UNSUPPORTED: "The default Jev settings location is not available on this host.",
  JEV_SETTINGS_RUNTIME_UNAVAILABLE: "No compatible OpenCode plugin instance has reported from this host.",
  JEV_SETTINGS_EXPLICIT_CONFIGURATION: "OpenCode plugin options take precedence over the panel settings.",
  JEV_SETTINGS_READ_FAILED: "The private Jev settings could not be read.",
  JEV_SETTINGS_WRITE_FAILED: "The private Jev settings could not be saved.",
  JEV_SETTINGS_PAYLOAD_TOO_LARGE: "The Jev settings request is larger than 512 bytes.",
  JEV_SETTINGS_BUSY: "Another Jev settings write is in progress.",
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
  JEV_SETTINGS_LOCATION_UNSUPPORTED: 422,
  JEV_SETTINGS_RUNTIME_UNAVAILABLE: 503,
  JEV_SETTINGS_EXPLICIT_CONFIGURATION: 409,
  JEV_SETTINGS_READ_FAILED: 503,
  JEV_SETTINGS_WRITE_FAILED: 503,
  JEV_SETTINGS_PAYLOAD_TOO_LARGE: 413,
  JEV_SETTINGS_BUSY: 409,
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
import { constants as constants2 } from "node:fs";
import { lstat as lstat2, open as open2 } from "node:fs/promises";
import { isAbsolute as isAbsolute2, join as join2, parse as parse2, resolve as resolve2, sep as sep2 } from "node:path";
var JEV_FILE_LIMIT = 5 * 1024 * 1024;
var MAX_ROW_BYTES = 2048;
var MAX_ROW_COUNT = 1e9;
var FILES = ["telemetry.jsonl.1", "telemetry.jsonl"];
var utf82 = new TextDecoder("utf-8", { fatal: true });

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
      source = JSON.parse(utf82.decode(rowBytes));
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
    return await lstat2(path);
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
  const base = parse2(root).root;
  const paths = [base];
  for (const segment of root.slice(base.length).split(sep2))
    paths.push(join2(paths.at(-1), segment));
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
    handle = await open2(path, constants2.O_RDONLY | constants2.O_NOFOLLOW | constants2.O_NONBLOCK);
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
  const names = FILES.map((name) => join2(root, name));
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
  const defaultData = join2(home, ".local", "share");
  const defaultRoot = join2(defaultData, "td-opencode-plugin", "jev");
  const paths = ancestorPaths(defaultRoot);
  let inFlight = null;
  const read = async () => {
    if (xdgDataHome && !xdgDataHome.includes("\x00") && isAbsolute2(xdgDataHome) && resolve2(xdgDataHome) !== defaultData) {
      throw new JevDataLocationError;
    }
    const uid = process.getuid?.();
    if (!isAbsolute2(home) || home.includes("\x00") || uid === undefined || !constants2.O_NOFOLLOW || !constants2.O_NONBLOCK) {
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
  return randomBytes2(16).toString("base64url");
}
function createApp(options) {
  const { runtime, root, token } = options;
  async function requestModelCheck(body) {
    if (body !== null && body.trim() !== "")
      onlyKeys(parseJsonObject(body), []);
    const requestId = (options.requestId ?? newRequestId)();
    const requestedAt = new Date(runtime.now()).toISOString();
    const text = JSON.stringify({ version: MODEL_CHECK_VERSION, requestId, requestedAt });
    const dir = join3(root, "requests");
    const target = join3(dir, "model-check.json");
    const temporary = join3(dir, `.model-check.${runtime.token()}.tmp`);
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
    if (pathname === "/jev-settings") {
      allowed("GET", "POST");
      if (url.search || url.hash)
        throw new ApiError("INVALID_REQUEST");
      if (method === "GET") {
        if (request.body !== null || request.headers["transfer-encoding"] !== undefined || request.headers["content-length"] !== undefined && request.headers["content-length"] !== "0") {
          throw new ApiError("INVALID_REQUEST");
        }
        if (!options.jevSettings)
          throw new ApiError("JEV_SETTINGS_LOCATION_UNSUPPORTED");
        return { status: 200, body: { ok: true, data: await options.jevSettings.read() } };
      }
      const contentType = request.headers["content-type"];
      if (request.body === null || contentType !== undefined && contentType.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
        throw new ApiError("INVALID_REQUEST");
      }
      if (Buffer.byteLength(request.body, "utf8") > JEV_SETTINGS_MAX_BYTES)
        throw new ApiError("JEV_SETTINGS_PAYLOAD_TOO_LARGE");
      const parsed = parseJsonObject(request.body);
      const settings = parsePanelJevSettings(parsed);
      if (!settings || request.body.match(/"(?:[^"\\]|\\.)*"\s*:/gu)?.length !== Object.keys(settings).length) {
        throw new ApiError("INVALID_REQUEST");
      }
      if (!options.jevSettings)
        throw new ApiError("JEV_SETTINGS_LOCATION_UNSUPPORTED");
      return { status: 202, body: { ok: true, data: await options.jevSettings.save(settings) } };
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
  return new Promise((resolve3, reject) => {
    let settings = false;
    try {
      settings = new URL(request.url ?? "/", "http://127.0.0.1").pathname === "/jev-settings";
    } catch {
      request.resume();
      reject(new ApiError("INVALID_REQUEST"));
      return;
    }
    const limit = settings ? JEV_SETTINGS_MAX_BYTES : MAX_BODY_BYTES;
    const tooLarge = () => new ApiError(settings ? "JEV_SETTINGS_PAYLOAD_TOO_LARGE" : "PAYLOAD_TOO_LARGE");
    const declared = Number(request.headers["content-length"] ?? 0);
    if (Number.isFinite(declared) && declared > limit) {
      request.resume();
      reject(tooLarge());
      return;
    }
    const chunks = [];
    let size = 0;
    let overflow = false;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (overflow)
        return;
      if (size > limit) {
        overflow = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => overflow ? reject(tooLarge()) : resolve3(Buffer.concat(chunks).toString("utf8")));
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

// service/jev-settings.ts
function createJevSettingsService(getStore) {
  let reading;
  let saving = false;
  const rethrow = (error, fallback) => {
    if (error instanceof ApiError)
      throw error;
    throw new ApiError(error instanceof JevSettingsLocationError ? "JEV_SETTINGS_LOCATION_UNSUPPORTED" : fallback);
  };
  async function inspect() {
    try {
      const store = getStore();
      const before = await store.read();
      const leases = await store.leases();
      const desired = await store.read();
      const managed = leases.filter((lease) => lease.source === "panel");
      const connected = managed.length > 0;
      const explicit = !connected && leases.some((lease) => lease.source === "explicit");
      const applied = before.revision === desired.revision && connected && managed.every((lease) => lease.revision === desired.revision);
      const view = {
        settings: desired.settings,
        status: explicit ? "explicit-configuration" : applied ? "applied" : "unknown"
      };
      return { store, view, connected };
    } catch (error) {
      return rethrow(error, "JEV_SETTINGS_READ_FAILED");
    }
  }
  return {
    read: () => reading ??= inspect().then(({ view }) => view).finally(() => {
      reading = undefined;
    }),
    async save(settings) {
      if (saving)
        throw new ApiError("JEV_SETTINGS_BUSY");
      saving = true;
      try {
        const { store, view, connected } = await inspect();
        if (view.status === "explicit-configuration")
          throw new ApiError("JEV_SETTINGS_EXPLICIT_CONFIGURATION");
        if (!connected)
          throw new ApiError("JEV_SETTINGS_RUNTIME_UNAVAILABLE");
        const saved = await store.save(settings);
        return { settings: saved.settings, status: "unknown" };
      } catch (error) {
        return rethrow(error, "JEV_SETTINGS_WRITE_FAILED");
      } finally {
        saving = false;
      }
    }
  };
}

// service/ports.ts
import { randomBytes as randomBytes3 } from "node:crypto";
import { constants as constants3, promises as fsp } from "node:fs";
var nodeFs = {
  async writeNew(path, text, mode) {
    const handle = await fsp.open(path, constants3.O_WRONLY | constants3.O_CREAT | constants3.O_EXCL, mode);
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
    token: () => randomBytes3(12).toString("hex")
  };
}

// service/main.ts
var port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
var token = process.env.OPENCHAMBER_SERVICE_TOKEN;
if (!Number.isInteger(port) || port <= 0 || port > 65535 || !token) {
  console.error("td-plugin service: OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required");
  process.exit(1);
}
var home = homedir2();
var app = createApp({
  runtime: nodeRuntime(),
  root: join4(home, ".td-opencode-plugin"),
  jevSummary: createJevSummaryReader(home, process.env.XDG_DATA_HOME),
  jevSettings: createJevSettingsService(() => hostJevSettingsStore()),
  token,
  log: (code) => console.error(`td-plugin service: ${code}`)
});
var server = createHttpServer(app);
server.listen(port, "127.0.0.1");
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
