import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createApp, type App, type AppResponse } from "../../../service/app.ts"
import { nodeFs, type Runtime } from "../../../service/ports.ts"

export const TOKEN = "test-token-not-a-real-secret"
export const START = Date.parse("2026-11-12T10:00:00.000Z")

export interface Clock {
  now(): number
  advance(ms: number): void
}

export function makeClock(start = START): Clock {
  let current = start
  return {
    now: () => current,
    advance: (ms) => {
      current += ms
    },
  }
}

export interface Env {
  readonly root: string
  readonly clock: Clock
  runtime(overrides?: Partial<Runtime>): Runtime
  cleanup(): void
}

let counter = 0

export function makeEnv(): Env {
  const root = mkdtempSync(join(tmpdir(), "td-plugin-service-"))
  const clock = makeClock()
  return {
    root,
    clock,
    // Time only moves when the test moves it.
    runtime: (overrides = {}) => ({
      fs: nodeFs,
      now: clock.now,
      token: () => `tok${String(++counter).padStart(8, "0")}`,
      ...overrides,
    }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

export function makeApp(env: Env, options: { runtime?: Runtime; requestId?: () => string } = {}): App {
  return createApp({
    runtime: options.runtime ?? env.runtime(),
    root: env.root,
    token: TOKEN,
    requestId: options.requestId,
  })
}

export async function call(
  app: App,
  method: string,
  url: string,
  body?: unknown,
  headers: Record<string, string | undefined> = { authorization: `Bearer ${TOKEN}` },
): Promise<AppResponse & { body: any }> {
  const response = await app.handle({
    method,
    url,
    headers,
    body: body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body),
  })
  return response as AppResponse & { body: any }
}
