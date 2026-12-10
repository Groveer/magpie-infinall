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
import { buildModels, entryOf, locked, normalizeModel } from "../src/models.mjs"
import { jwtExp, makeSession, newRefresh } from "../src/session.mjs"
import { codeError, loginError, normalizeCode, normalizeEmail, normalizePassword } from "../src/login.mjs"
import { errorOf, onceAgain, waitFor } from "../src/http.mjs"
import { creditWindow } from "../src/chat.mjs"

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

test("splitMessages leaves the system out of the message when the conversation has it", () => {
  const { message, history, title, system } = splitMessages([
    { role: "system", content: "You are terse." },
    { role: "user", content: "Hi" },
    { role: "assistant", content: "Hello." },
    { role: "user", content: "How are you?" },
  ], "relay instructions", { carrySystem: false })
  assert.equal(system, "You are terse.")
  assert.equal(message, "How are you?\n\nrelay instructions", "the tool preamble still goes every turn")
  assert.equal(history[0].content, "You are terse.\n\nHi", "the system rides on the first user turn")
  assert.equal(title, "Hi", "and the title is the user's own words")
})

test("splitMessages keeps the system in the message when no earlier user turn can carry it", () => {
  const { message, history } = splitMessages([
    { role: "system", content: "You are terse." },
    { role: "user", content: "Hi" },
  ], "", { carrySystem: false })
  assert.equal(message, "You are terse.\n\nHi")
  assert.deepEqual(history, [])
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

test("waitFor takes the wait the service named, within reason", () => {
  const said = (headers) => waitFor({ headers: new Headers(headers) })
  assert.equal(said({ "Retry-After": "3" }), 3000, "seconds")
  assert.equal(said({ "x-ratelimit-reset": "12" }), 12_000, "the reset window, when no Retry-After")
  assert.equal(said({ "Retry-After": "0" }), 500, "never a stall under half a second")
  assert.equal(said({ "Retry-After": "600" }), 30_000, "never a wait past half a minute")
  assert.equal(said({}), 2000, "and a plain wait when nothing was said")
  assert.equal(said({ "x-ratelimit-reset-expensive": "20" }), 20_000, "the chat's own budget names its reset")
  assert.equal(said({ "x-ratelimit-reset-expensive": "20", "x-ratelimit-reset": "5" }), 20_000, "and the longer reset is waited out")
})

test("errorOf names a 402 as credit run out, and signs nothing out", () => {
  const err = errorOf(402, JSON.stringify({ message: "insufficient credits" }), "开始对话")
  assert.match(err.message, /credits 不足（HTTP 402）/)
  assert.equal(err.signIn, "")
})

test("entryOf says every modality as a boolean, and takes no attachment", () => {
  const chat = entryOf(normalizeModel({ id: "claude-opus-5-5", vision: true }))
  assert.equal(chat.capabilities.attachment, false)
  assert.deepEqual(chat.capabilities.input, { text: true, image: false, audio: false, video: false, pdf: false })
  const image = entryOf(normalizeModel({ id: "gpt-image-2" }, "image"))
  assert.equal(image.capabilities.input.image, false)
  assert.equal(image.capabilities.output.image, true)
})

test("creditWindow tells a share of the grants, or only words without one", () => {
  assert.deepEqual(creditWindow({ balance: 250, granted: 1000 }), {
    name: "credits", used: 75, amount: 750, limit: 1000, unit: "credits", display: "剩 250 / 1,000 credits",
  })
  assert.ok(creditWindow({ balance: -100, granted: 1000 }).used > 100, "a negative balance is over the limit")
  const words = creditWindow({ balance: 1000, granted: 0 })
  assert.equal(words.used, undefined, "no grant, no share")
  assert.equal(words.limit, undefined)
  assert.equal(creditWindow({ balance: NaN }), undefined)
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

test("buildModels leaves out a model the plan has not opened", () => {
  const out = buildModels([
    { id: "claude-opus-5-5", locked: false },
    { id: "gpt-6.2-sol", locked: true },
    { id: "FW-GLM-5.3" },
  ])
  assert.deepEqual(Object.keys(out).sort(), ["FW-GLM-5.3", "claude-opus-5-5"])
  assert.equal(locked({ locked: "true" }), true, "a flag sent as a string too")
  assert.equal(locked({}), false, "no flag is an open model")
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

test("normalizeCode reads a pasted code and turns away anything else", () => {
  assert.equal(normalizeCode(" 246 810\n"), "246810")
  assert.equal(normalizeCode("246-810"), "246810")
  assert.throws(() => normalizeCode(""), /没有填写/)
  assert.throws(() => normalizeCode("12ab"), /6 位数字/)
  assert.throws(() => normalizeCode("1234567"), /6 位数字/)
})

test("codeError names a wrong, expired or throttled code, and a locked account", () => {
  const of = (errorCode) => codeError(400, JSON.stringify({ success: false, errorCode }), "验证码登录", "验证码不正确或已过期，请重新开始登录")
  assert.match(of("OTP_INVALID").message, /验证码不正确/)
  assert.match(of("INVALID_OTP").message, /验证码不正确/)
  assert.match(of("OTP_EXPIRED").message, /已过期/)
  assert.match(of("OTP_RATE_LIMITED").message, /频繁/)
  assert.match(of("ACCOUNT_LOCKED").message, /锁定/)
})

test("codeError says what the step turned away, and signs nothing out", () => {
  // mailing a code turns away the address, not a code nobody has yet
  const sent = codeError(403, JSON.stringify({ message: "Forbidden" }), "发送验证码", "上游没有接受这个邮箱")
  assert.match(sent.message, /发送验证码被拒绝，上游没有接受这个邮箱/)
  assert.doesNotMatch(sent.message, /验证码不正确/)
  assert.ok(!sent.signIn, "a failed code step is not a sign-out")
  const blocked = codeError(403, '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN"><HTML><HEAD><TITLE>403</TITLE>', "发送验证码", "上游没有接受这个邮箱")
  assert.match(blocked.message, /网关拦截/)
  assert.match(codeError(429, "", "发送验证码", "上游没有接受这个邮箱").message, /过于频繁/)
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
