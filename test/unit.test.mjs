// The pure pieces of the translation and catalog, no network.

import { test } from "node:test"
import assert from "node:assert/strict"
import {
  buildToolPreamble,
  isChatCompletion,
  openaiToolCalls,
  parseToolCalls,
  splitMessages,
  streamChunk,
  upstreamId,
} from "../src/translate.mjs"
import { buildModels, entryOf, normalizeModel } from "../src/models.mjs"
import { jwtExp, makeSession, newRefresh } from "../src/session.mjs"
import { sseEvents } from "../src/chat.mjs"
import { loginError, normalizeEmail, normalizePassword } from "../src/login.mjs"
import { errorOf, onceAgain } from "../src/http.mjs"

test("errorOf reads an HTML 403 as a gateway block, not a sign-out", () => {
  const err = errorOf(403, "<!DOCTYPE HTML PUBLIC \"-//W3C//DTD HTML 4.01//EN\"><HTML><HEAD><TITLE>ERROR: The request could not be satisfied</TITLE>", "续期 refresh_token")
  assert.equal(err.status, 403)
  assert.equal(err.signIn, "")
  assert.match(err.message, /网关拦截|稍后再试/)
})
test("errorOf still reads a JSON 403 as the token being turned away", () => {
  const err = errorOf(403, JSON.stringify({ message: "invalid" }), "续期 refresh_token")
  assert.equal(err.signIn, "expired")
})

test("onceAgain asks a second time after a 5xx, and stops there", async () => {
  let n = 0
  const second = await onceAgain(async () => ({ status: ++n === 1 ? 500 : 200 }), { wait: 1 })
  assert.equal(second.status, 200)
  assert.equal(n, 2)

  let m = 0
  const twice = await onceAgain(async () => ({ status: 500, n: ++m }), { wait: 1 })
  assert.equal(twice.status, 500)
  assert.equal(twice.n, 2, "two tries, and the last answer stands")

  let k = 0
  await onceAgain(async () => ({ status: 401, k: ++k }), { wait: 1 })
  assert.equal(k, 1, "a 4xx is not asked again")
})

test("splitMessages folds the system message into the last user turn", () => {
  const { message, history, title } = splitMessages([
    { role: "system", content: "You are terse." },
    { role: "user", content: "Hi" },
    { role: "assistant", content: "Hello." },
    { role: "user", content: "How are you?" },
  ])
  assert.equal(message, "You are terse.\n\nHow are you?")
  assert.equal(history.length, 2)
  assert.equal(history[0].content, "Hi")
  assert.ok(title.includes("Hi"))
})

test("splitMessages renders assistant tool_calls and tool results", () => {
  const { history, message } = splitMessages([
    { role: "user", content: "hi" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", function: { name: "get", arguments: '{"a":1}' } }] },
    { role: "tool", name: "get", content: "42" },
  ], "relay instructions")
  assert.match(history[1].content, /\[Tool call: get with arguments/)
  assert.equal(message, "[Tool result from get]: 42\n\nrelay instructions")
})

test("sseEvents ends on [DONE], and flushes a [DONE] the stream ends on", () => {
  const seen = []
  const h = sseEvents((p) => seen.push(p))
  h(`data: "hi"\n\ndata: [DONE]\n\n`)
  assert.deepEqual(seen, ['"hi"'])

  // a stream that ends right after the [DONE] line, no blank line after
  const seen2 = []
  const h2 = sseEvents((p) => seen2.push(p))
  h2(`data: "a"\n\ndata: [DONE]\n`)
  assert.deepEqual(seen2, ['"a"'])
  assert.equal(h2.end(), "done")
})

test("sseEvents drops what arrives after the run's end", () => {
  // the upstream replays a finished run on the same stream: everything
  // after the event stop names has to be ignored, not appended
  const seen = []
  let status = ""
  const h = sseEvents((p) => { seen.push(p); if (p.includes("run_end")) status = "ok" }, { stop: () => !!status })
  assert.equal(h('data: {"type":"text","text":"a"}\n\ndata: {"type":"run_end","status":"ok"}\n\ndata: {"type":"text","text":"a"}\n\n'), "done")
  assert.equal(h('data: {"type":"text","text":"a"}\n\n'), "done", "later chunks are ignored")
  assert.equal(seen.length, 2, "the replay never reaches the handler")
})

test("parseToolCalls pulls tool_call blocks out of an answer", () => {
  const text = "Working on it.\n```tool_call\n{\"name\":\"search\",\"arguments\":{\"q\":\"x\"}}\n```\nDone."
  const { text: clean, calls } = parseToolCalls(text, ["search"])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "search")
  assert.equal(calls[0].arguments, '{"q":"x"}')
  assert.equal(clean, "Working on it.\n\nDone.")
})

test("parseToolCalls falls back to a bare JSON object", () => {
  const { text, calls } = parseToolCalls('{"name":"search","arguments":{"q":"x"}}', ["search"])
  assert.equal(calls.length, 1)
  assert.equal(text, "")
})

test("openaiToolCalls renders OpenAI's tool_calls shape", () => {
  const [call] = openaiToolCalls([{ name: "search", arguments: '{"q":"x"}' }])
  assert.match(call.id, /^call_/)
  assert.equal(call.type, "function")
  assert.equal(call.function.name, "search")
  assert.equal(call.function.arguments, '{"q":"x"}')
})

test("buildToolPreamble asks for fenced blocks", () => {
  const preamble = buildToolPreamble(
    [{ function: { name: "search", description: "Find things", parameters: { type: "object", properties: { q: { type: "string" } } } } }],
    "auto",
  )
  assert.match(preamble, /tool_call/)
  assert.match(preamble, /search/)
  assert.match(preamble, /Find things/)
  // no tools, no preamble
  assert.equal(buildToolPreamble([]), "")
  // tool_choice "none" still names the tools in the preamble, but the
  // caller forbade calls — translateCompletion passes no tools so no block
  // is solicited. buildToolPreamble itself doesn't treat none specially:
  // it only omits the forced suffix.
  const none = buildToolPreamble(
    [{ function: { name: "search", description: "Find things", parameters: { type: "object", properties: {} } } }],
    "none",
  )
  assert.doesNotMatch(none, /MUST call/)
})

test("upstreamId maps short aliases to the catalog's ids", () => {
  assert.equal(upstreamId("claude-opus"), "claude-opus-5-5")
  assert.equal(upstreamId("glm"), "FW-GLM-5.3")
  assert.equal(upstreamId("claude-opus-5-5"), "claude-opus-5-5")
  assert.equal(upstreamId("something-else"), "something-else")
})

test("isChatCompletion recognizes a chat completion URL", () => {
  assert.ok(isChatCompletion("https://x/v1/chat/completions"))
  assert.ok(isChatCompletion("https://x/v1/chat/completions/"))
  assert.ok(!isChatCompletion("https://x/v1/embeddings"))
})

test("streamChunk is one OpenAI chunk", () => {
  const chunk = streamChunk("id", "model", { delta: { content: "hi" } })
  assert.equal(chunk.object, "chat.completion.chunk")
  assert.equal(chunk.choices[0].delta.content, "hi")
  const last = streamChunk("id", "model", { delta: {}, finish: "stop" })
  assert.equal(last.choices[0].finish_reason, "stop")
})

test("normalizeModel reads a catalog entry", () => {
  const model = normalizeModel({ id: "claude-opus-5-5", display_name: "Opus" })
  assert.equal(model.id, "claude-opus-5-5")
  assert.equal(model.name, "Opus")
  assert.equal(model.kind, "chat")
})

test("buildModels lists the merged catalog, keyed by id", () => {
  const out = buildModels(
    [{ id: "claude-opus-5-5", display_name: "Opus" }, { id: "gpt-image-2", kind: "image" }],
    { baseURL: "https://x/api/v1", account: "infinall" },
  )
  assert.ok(out["claude-opus-5-5"])
  assert.ok(out["gpt-image-2"])
  assert.equal(out["gpt-image-2"].capabilities.output.image, true)
  assert.equal(out["claude-opus-5-5"].api.url, "https://x/api/v1")
})

test("jwtExp reads a JWT's expiry", () => {
  const header = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url")
  const exp = Math.floor(Date.now() / 1000) + 900
  const payload = Buffer.from(JSON.stringify({ exp })).toString("base64url")
  const token = `${header}.${payload}.sig`
  assert.equal(jwtExp(token), exp * 1000)
  assert.equal(jwtExp("not-a-jwt"), 0)
})

test("newRefresh reads a rotated cookie off Set-Cookie", () => {
  const headers = { getSetCookie: () => ['refresh_token=rotated-abc; Path=/; HttpOnly'] }
  assert.equal(newRefresh(headers), "rotated-abc")
  assert.equal(newRefresh({ getSetCookie: () => [] }), "")
})

// magpie hands the auth hooks an async getAuth (`async () => authCopy(key)`
// in host.js), so a session that read it synchronously saw a Promise, took
// its missing type for a signed-out account and failed every request.
test("makeSession reads an async getAuth, as magpie hands it", async () => {
  const auth = { type: "oauth", refresh: "refresh-abc", access: "access-abc", expires: Date.now() + 3_600_000 }
  const session = makeSession(async () => auth)
  assert.deepEqual(await session.now(), { access: "access-abc", expires: auth.expires })
})

test("makeSession reads a sync getAuth too", async () => {
  const auth = { type: "oauth", refresh: "refresh-abc", access: "access-abc", expires: Date.now() + 3_600_000 }
  const session = makeSession(() => auth)
  assert.equal((await session.now()).access, "access-abc")
})

test("makeSession sends the newer of magpie's access and its own", async () => {
  // a renewal on magpie's clock replaces the access; the older one is not
  // accepted by the upstream, so the newer one has to win
  let auth = { type: "oauth", refresh: "r", access: "old", expires: Date.now() + 600_000 }
  const session = makeSession(async () => auth)
  assert.equal((await session.now()).access, "old")
  auth = { ...auth, access: "new", expires: Date.now() + 900_000 }
  assert.equal((await session.now()).access, "new")
})

test("normalizeEmail reads the address a person types", () => {
  assert.equal(normalizeEmail("  Some.One@Example.COM "), "some.one@example.com")
  assert.throws(() => normalizeEmail(""), /邮箱/)
  assert.throws(() => normalizeEmail("not-an-email"), /格式/)
  assert.throws(() => normalizeEmail(`${"a".repeat(250)}@example.com`), /太长/)
})

test("normalizePassword keeps the password exactly as typed", () => {
  assert.equal(normalizePassword("  spaced  "), "  spaced  ")
  assert.throws(() => normalizePassword(""), /密码/)
  assert.throws(() => normalizePassword("   "), /密码/)
})

test("loginError reads a wrong password as such, and names the way out", () => {
  const err = loginError(
    401,
    JSON.stringify({
      statusCode: 401,
      message: "Invalid credentials",
      error: "UnauthorizedException",
      errorCode: "INVALID_CREDENTIALS",
    }),
  )
  assert.equal(err.status, 401)
  assert.equal(err.signIn, "", "a failed login is not a sign-out")
  assert.match(err.message, /邮箱或密码不正确/)
  assert.match(err.message, /设置 → 安全/, "the way out of a passwordless account")
  assert.match(err.message, /Invalid credentials/, "the upstream's own words")
  assert.doesNotMatch(err.message, /UnauthorizedException/, "not its exception's name")
})

test("loginError keeps a gateway HTML 403 away from the password hint", () => {
  const err = loginError(403, '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN"><HTML><HEAD><TITLE>502</TITLE>')
  assert.equal(err.status, 403)
  assert.equal(err.signIn, "")
  assert.match(err.message, /网关拦截/)
  assert.doesNotMatch(err.message, /设置 → 安全/, "a blocked request is not a wrong password")
})

test("loginError names a locked account, a throttled upstream, a broken one", () => {
  assert.match(loginError(403, JSON.stringify({ errorCode: "ACCOUNT_LOCKED" })).message, /锁定/)
  assert.match(loginError(429, "").message, /过于频繁/)
  assert.match(loginError(503, "").message, /服务端/)
  assert.match(loginError(404, "").message, /不存在/)
})
