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

// the answer the mock's chat streams, as SSE events
export function chatEvents(text, { routed } = {}) {
  const parts = []
  if (routed) parts.push(`data: ${JSON.stringify({ type: "model", model: routed })}`)
  for (const chunk of text.match(/[\s\S]{1,4}/g) ?? []) parts.push(`data: ${JSON.stringify(chunk)}`)
  parts.push(`data: ${JSON.stringify({ type: "run_end", status: "ok" })}`)
  parts.push("data: [DONE]")
  return parts.map((line) => `${line}\n\n`).join("")
}

// startMock brings up a mock server and returns the handles tests use.
// stopMock shuts it down.
export async function startMock({
  rotated = false,
  tokenInBody = false,
  answer = "Hello, world!",
  replay = false,
  silent = false,
  storedAnswer,
  failOnce = [],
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
  let answers = [].concat(answer)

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
        if (turned) headers["Set-Cookie"] = `refresh_token=${turned}; Path=/; HttpOnly`
        res.writeHead(200, headers)
        res.end(JSON.stringify({ data: { accessToken: makeJwt() } }))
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

      if (path === "/api/v1/chat/api/chat") {
        if (!access) {
          res.writeHead(401, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: { message: "no access" } }))
          return
        }
        const runId = `run-${randomUUID()}`
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ data: { run_id: runId } }))
        return
      }

      const runMatch = path.match(/^\/api\/v1\/chat\/api\/runs\/([^/]+)\/events$/)
      if (runMatch) {
        if (!access) {
          res.writeHead(401, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: { message: "no access" } }))
          return
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" })
        // the real upstream replays a finished run on the same stream: with
        // replay on, the mock does too, so a reader that stops at the run's
        // end shows up as not doubling the answer
        if (silent) {
          // and it sometimes closes a stream before the run answers, with
          // the answer only to be read from the run itself
          res.end(`id: 1\ndata: {"type":"model","model":"claude-opus-5-5"}\n\n`)
          return
        }
        const run = chatEvents(answers.length > 1 ? answers.shift() : answers[0], { routed: "claude-opus-5-5" })
        res.end(replay ? run + run : run)
        return
      }

      // a run's own record, which is where an answer the stream never said
      // is read from
      const runOne = path.match(/^\/api\/v1\/chat\/api\/runs\/([^/]+)$/)
      if (runOne) {
        if (!access) {
          res.writeHead(401, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: { message: "no access" } }))
          return
        }
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(
          JSON.stringify({
            id: runOne[1],
            conversation_id: "conversation-mock",
            status: "done",
            assistant_seq: 1,
            content: storedAnswer ?? (silent ? answer : ""),
            model: "claude-opus-5-5",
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
