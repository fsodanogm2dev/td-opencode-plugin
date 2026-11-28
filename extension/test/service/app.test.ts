import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, readdirSync } from "node:fs"
import { createApp } from "../../service/app.ts"
import { ApiError } from "../../service/contract.ts"
import { TOKEN, call, makeApp, makeEnv, type Env } from "./support/harness.ts"

let env: Env
afterEach(() => env?.cleanup())

describe("authentication and transport rules", () => {
  test("every route, /health included, needs the bearer token", async () => {
    env = makeEnv()
    const app = makeApp(env)
    for (const [method, url] of [["GET", "/health"], ["POST", "/model-check"], ["GET", "/nope"]]) {
      const none = await call(app, method!, url!, undefined, {})
      expect(none.status).toBe(401)
      expect(none.body).toEqual({ ok: false, error: { code: "UNAUTHORIZED", message: "The request has no valid service token." } })
      expect((await call(app, method!, url!, undefined, { authorization: "Bearer wrong" })).status).toBe(401)
      expect((await call(app, method!, url!, undefined, { authorization: TOKEN })).status).toBe(401)
    }
    expect(readdirSync(env.root)).toEqual([])
  })

  test("health answers ok with the token", async () => {
    env = makeEnv()
    const response = await call(makeApp(env), "GET", "/health")
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ ok: true })
    expect((await call(makeApp(env), "POST", "/health")).status).toBe(405)
  })

  test("the service has no routes besides /health and /model-check", async () => {
    env = makeEnv()
    const app = makeApp(env)
    for (const [method, url] of [
      ["GET", "/nope"],
      ["GET", "/state"],
      ["POST", "/guards"],
      ["DELETE", "/guards/x"],
      ["POST", "/activations"],
      ["POST", "/store/recover"],
    ]) {
      const response = await call(app, method!, url!, {})
      expect(response.status).toBe(404)
      expect(response.body.error.code).toBe("NOT_FOUND")
    }
    expect(readdirSync(env.root)).toEqual([])
    expect(existsSync(`${env.root}/guards`)).toBe(false)
  })

  test("an unexpected failure answers INTERNAL_ERROR with fixed prose and logs only the code", async () => {
    env = makeEnv()
    const logged: string[] = []
    const app = createApp({
      runtime: env.runtime({
        now: () => {
          throw new Error(`boom ${env.root} ${TOKEN}`)
        },
      }),
      root: env.root,
      token: TOKEN,
      log: (code) => logged.push(code),
    })
    const response = await call(app, "POST", "/model-check")
    expect(response.status).toBe(503)
    expect(response.body).toEqual({ ok: false, error: { code: "INTERNAL_ERROR", message: new ApiError("INTERNAL_ERROR").message } })
    expect(JSON.stringify(response.body)).not.toContain(env.root)
    expect(logged).toEqual(["INTERNAL_ERROR"])
  })
})
