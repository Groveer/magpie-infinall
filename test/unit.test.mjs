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
import { jwtExp, newRefresh } from "../src/session.mjs"
import { sseEvents } from "../src/chat.mjs"
import { normalizeRefresh } from "../src/base.mjs"
import { errorOf } from "../src/http.mjs"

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
  ])
  assert.match(history[1].content, /\[Tool call: get with arguments/)
  assert.match(message, /\[Tool result from get\]: 42/)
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

test("normalizeRefresh reads a pasted cookie value", () => {
  assert.equal(normalizeRefresh("  abcdefghij  "), "abcdefghij")
  assert.equal(normalizeRefresh('refresh_token=abcdefghij; Path=/'), "abcdefghij")
  assert.throws(() => normalizeRefresh(""), /refresh_token/)
  assert.throws(() => normalizeRefresh("short"), /太短/)
  // a whole cookie string carrying refresh_token among others
  assert.equal(
    normalizeRefresh("_ga=GA1.2.1; refresh_token=abcdefghij; theme=dark"),
    "abcdefghij",
  )
  // a long opaque token is accepted (Infinall's is bigger than 512)
  const long = "a".repeat(600)
  assert.equal(normalizeRefresh(long), long)
  assert.throws(() => normalizeRefresh("a".repeat(5000)), /太长/)
})
