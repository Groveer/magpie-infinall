// A local mock of Infinall's upstream, on a loopback port.
//
// It answers the endpoints the plugin talks to: /auth/refresh (a cookie
// in, an access JWT and sometimes a rotated refresh_token out), the chat
// and image catalogs, and a two-step chat (a run_id from the multipart
// POST, then an SSE stream from the events GET). The tests point the
// plugin at this server by passing the base through its config hook.

import { createServer } from "node:http"
import { createHmac, randomUUID } from "node:crypto"

// a refresh_token the mock accepts
export const REFRESH = "mock-refresh-token-abcdefghijklmnopqrstuvwxyz"

// the account the mock signs in with, and a password it turns away
export const EMAIL = "test@example.com"
export const PASSWORD = "correct-horse-battery-staple"
export const BAD_PASSWORD = "wrong-password"

// the code the mock "mails" for a code sign-in, and the attempt it names
export const OTP_CODE = "246810"
export const OTP_SESSION = "otp-session-mock"

// an account that signs in with Google only: it takes no code
export const GOOGLE_EMAIL = "google@example.com"

// the access JWT the mock issues: a real (unsigned, but shaped) token
// whose exp is far in the future, so a renewal isn't asked for mid-test.
function makeJwt(secondsFromNow = 900) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")
  const payload = Buffer.from(JSON.stringify({ sub: "mock", exp: Math.floor(Date.now() / 1000) + secondsFromNow })).toString("base64url")
  const sig = createHmac("sha256", "mock-secret").update(`${header}.${payload}`).digest("base64url")
  return `${header}.${payload}.${sig}`
}

// the catalog the mock lists: the seven the upstream is known to route to
export const CHAT_CATALOG = [
  { id: "claude-opus-5-5", display_name: "Claude Opus 5.5" },
  { id: "claude-sonnet-5-5", display_name: "Claude Sonnet 5.5" },
  { id: "claude-fable-5-2", display_name: "Claude Fable 5.2" },
  { id: "gpt-6.2-astra", display_name: "GPT 6.2 Astra" },
  { id: "gpt-6.2-sol", display_name: "GPT 6.2 Sol" },
  { id: "FW-GLM-5.3", display_name: "GLM 5.3" },
  { id: "Kimi-K3.1-Pro", display_name: "Kimi K3.1 Pro" },
]

export const IMAGE_CATALOG = [{ id: "gpt-image-2", display_name: "Image 2" }]

// GROW_LOOKS is how many looks at a growing run's record it takes to write
// its whole answer.
const GROW_LOOKS = 3

// startMock brings up a mock server and returns the handles tests use.
// stopMock shuts it down.
export async function startMock({
  rotated = false,
  tokenInBody = false,
  answer = "Hello, world!",
  grows = false,
  throttleRun = false,
  failOnce = [],
  // hangs: a run that never writes and never ends until it is stopped, as
  // the upstream's runs sometimes do
  hangs = false,
  // rotateInBody: a rotated refresh_token comes back as data.refreshToken
  // in the refresh answer's body instead of in Set-Cookie
  rotateInBody = false,
  // runIdKey: the key the chat answer names its run under (data.<key>)
  runIdKey = "run_id",
} = {}) {
  // paths that answer a 500 on the first look only: the upstream does that
  // now and then, and the plugin asks again
  const broken = new Set(failOnce)
  const requests = []
  // which cookie the refresh endpoint takes next: the original, then, once
  // rotated, the rotated value on every later call (so a session that
  // remembers its own rotation can renew again, and one that reads magpie's
  // stale copy cannot)
  let current = REFRESH
  const answers = [].concat(answer)
  const runs = new Map()

  const rotate = () => {
    if (!rotated) return null
    current = `rotated-${randomUUID()}`
    return current
  }

  const server = createServer((req, res) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8")
      const url = new URL(req.url, "http://localhost")
      const path = url.pathname
      requests.push({ method: req.method, path, body, headers: req.headers })

      if (broken.delete(path)) {
        res.writeHead(500, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: { message: "temporarily unavailable" } }))
        return
      }

      // the access the plugin sends as Bearer
      const auth = String(req.headers.authorization ?? "")
      const access = auth.startsWith("Bearer ") ? auth.slice(7) : ""

      if (path === "/api/v1/auth/login") {
        const parsed = (() => {
          try {
            return JSON.parse(body)
          } catch {
            return {}
          }
        })()
        if (parsed?.email !== EMAIL || parsed?.password !== PASSWORD) {
          res.writeHead(401, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ success: false, message: "Invalid email or password" }))
          return
        }
        // a login mints a fresh session: the cookie starts at the original
        current = REFRESH
        const headers = { "Content-Type": "application/json" }
        const data = { email: EMAIL, userId: "user-mock", accessToken: makeJwt() }
        // a login that hands the token back in the body rather than a
        // Set-Cookie: the plugin reads either
        if (tokenInBody) data.refreshToken = REFRESH
        else headers["Set-Cookie"] = `refresh_token=${REFRESH}; Path=/; HttpOnly`
        res.writeHead(200, headers)
        res.end(JSON.stringify({ success: true, data }))
        return
      }

      // which ways in an address takes: the account above takes a code or
      // its password, the Google one neither, any other has no account
      if (path === "/api/v1/auth/methods") {
        const email = (() => {
          try {
            return String(JSON.parse(body)?.email ?? "")
          } catch {
            return ""
          }
        })()
        const data =
          email === EMAIL
            ? { exists: true, methods: ["otp", "password"] }
            : email === GOOGLE_EMAIL
              ? { exists: true, methods: ["google"] }
              : { exists: false, methods: ["otp"] }
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ success: true, data }))
        return
      }

      // the code sign-in: identify "mails" a code and names the attempt,
      // verify trades the attempt and the code for a session as a login does
      if (path === "/api/v1/auth/identify" || path === "/api/v1/auth/verify") {
        const parsed = (() => {
          try {
            return JSON.parse(body)
          } catch {
            return {}
          }
        })()
        if (path === "/api/v1/auth/identify") {
          if (!String(parsed?.email ?? "").includes("@")) {
            res.writeHead(400, { "Content-Type": "application/json" })
            res.end(JSON.stringify({ success: false, errorCode: "INVALID_EMAIL", message: "Invalid email" }))
            return
          }
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ success: true, data: { sessionId: OTP_SESSION } }))
          return
        }
        if (parsed?.sessionId !== OTP_SESSION || parsed?.code !== OTP_CODE) {
          res.writeHead(400, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ success: false, errorCode: "OTP_INVALID", message: "Invalid code" }))
          return
        }
        current = REFRESH
        const headers = { "Content-Type": "application/json" }
        const data = { userId: "user-mock", accessToken: makeJwt(), isNewUser: false }
        if (tokenInBody) data.refreshToken = REFRESH
        else headers["Set-Cookie"] = `refresh_token=${REFRESH}; Path=/; HttpOnly`
        res.writeHead(200, headers)
        res.end(JSON.stringify({ success: true, data }))
        return
      }

      if (path === "/api/v1/auth/refresh") {
        const cookie = String(req.headers.cookie ?? "")
        const m = cookie.match(/refresh_token=([^;\s]+)/)
        const token = m ? m[1] : ""
        if (token !== current) {
          res.writeHead(401, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: { message: "invalid refresh token" } }))
          return
        }
        const headers = { "Content-Type": "application/json" }
        const turned = rotate()
        const data = { accessToken: makeJwt() }
        if (turned && rotateInBody) data.refreshToken = turned
        else if (turned) headers["Set-Cookie"] = `refresh_token=${turned}; Path=/; HttpOnly`
        res.writeHead(200, headers)
        res.end(JSON.stringify({ data }))
        return
      }

      if (path === "/api/v1/chat/api/models") {
        if (!access) {
          res.writeHead(401, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: { message: "no access" } }))
          return
        }
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ models: CHAT_CATALOG }))
        return
      }

      if (path === "/api/v1/chat/api/create/models") {
        if (!access) {
          res.writeHead(401, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: { message: "no access" } }))
          return
        }
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ image: IMAGE_CATALOG }))
        return
      }

      if (path === "/api/v1/credits/balance") {
        if (!access) {
          res.writeHead(401, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: { message: "no access" } }))
          return
        }
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ success: true, data: { free_credits: 1000, pro_credits: 0, total: 1000, is_negative: false } }))
        return
      }

      // the ledger: two grants (1500 in all) and a spend, which is not one
      if (path === "/api/v1/credits/transactions") {
        if (!access) {
          res.writeHead(401, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: { message: "no access" } }))
          return
        }
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ success: true, data: { transactions: [
          { amount: 1000, transaction_type: "grant" },
          { amount: 500, transaction_type: "grant" },
          { amount: -500, transaction_type: "usage" },
        ] } }))
        return
      }

      if (path === "/api/v1/chat/api/chat") {
        if (!access) {
          res.writeHead(401, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: { message: "no access" } }))
          return
        }
        const runId = `run-${randomUUID()}`
        const conv = String(body ?? "").match(/name="conversation_id"\r\n\r\n([^\r]*)/)?.[1] ?? ""
        runs.set(runId, { answer: answers.length > 1 ? answers.shift() : answers[0], looks: 0, conv, stopped: false, done: false })
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ data: { [runIdKey]: runId } }))
        return
      }

      // the live runs, as the app lists them: one entry per run still going
      if (path === "/api/v1/chat/api/runs" && req.method === "GET") {
        const live = [...runs].filter(([, r]) => !r.stopped && !r.done)
          .map(([id, r]) => ({ id, conversation_id: r.conv, assistant_seq: 1 }))
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ runs: live }))
        return
      }

      // the app's stop button
      const stopOne = path.match(/^\/api\/v1\/chat\/api\/runs\/([^/]+)\/stop$/)
      if (stopOne && req.method === "POST") {
        const run = runs.get(stopOne[1])
        if (run) run.stopped = true
        res.writeHead(201, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ stopped: !!run }))
        return
      }

      // a run's own record: the answer as it has been written so far
      const runOne = path.match(/^\/api\/v1\/chat\/api\/runs\/([^/]+)$/)
      if (runOne) {
        if (!access) {
          res.writeHead(401, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: { message: "no access" } }))
          return
        }
        const id = runOne[1]
        const run = runs.get(id)
        run.looks += 1
        // without grows the run is already finished on the first look;
        // with it, three looks are enough to write the whole answer
        const part = grows ? Math.min(run.looks, GROW_LOOKS) : GROW_LOOKS
        const written = run.answer.slice(0, Math.ceil((run.answer.length * part) / GROW_LOOKS))
        const done = part >= GROW_LOOKS
        if (run.stopped || hangs) {
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ id, conversation_id: run.conv, status: run.stopped ? "stopped" : "running", assistant_seq: 1, content: "", model: null }))
          return
        }
        if (done) run.done = true
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(
          JSON.stringify({
            id,
            conversation_id: "conversation-mock",
            status: done ? "done" : "running",
            assistant_seq: 1,
            content: written,
            model: done ? "claude-opus-5-5" : null,
          }),
        )
        return
      }

      if (path === "/__log") {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ requests }))
        return
      }

      res.writeHead(404, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: { message: "not found" } }))
    })
  })

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  const base = `http://127.0.0.1:${address.port}`

  return {
    base,
    refresh: REFRESH,
    email: EMAIL,
    password: PASSWORD,
    requests,
    setRotated(v) {
      rotated = v
      current = REFRESH
    },
    setHangs(v) {
      hangs = v
    },
    setRotateInBody(v) {
      rotateInBody = v
    },
    setRunIdKey(k) {
      runIdKey = k
    },
    stop: () => new Promise((resolve) => server.close(resolve)),
  }
}

// withMock runs fn against a fresh mock (one test's worth).
export async function withMock(fn) {
  const m = await startMock()
  try {
    return await fn(m)
  } finally {
    await m.stop()
  }
}
