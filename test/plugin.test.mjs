// A test runner for the plugin against a live mock.
//
// Each test spawns a child Node process that imports the plugin fresh, so
// the plugin's constants read INFINALL_BASE / INFINALL_CREDITS_BASE off the
// mock's loopback port (ESM reads its module constants once, and the mock
// has to be up before the plugin is imported).

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BAD_PASSWORD, GOOGLE_EMAIL, OTP_CODE, OTP_SESSION, startMock } from "./mock.mjs"

const RUNNER = new URL("plugin-runner.mjs", import.meta.url)

// runOne spawns a child that imports the plugin against one mock, and
// returns what the child printed as a JSON value. The child exits 1 and
// carries the error in its JSON when a step failed.
async function runOne(env, which) {
  const mock = await startMock({
    rotated: !!env.rotated,
    tokenInBody: !!env.tokenInBody,
    answer: env.answer,
    grows: !!env.grows,
    throttleRun: !!env.throttleRun,
    failOnce: env.failOnce ?? [],
  })
  try {
    const fullEnv = {
      ...process.env,
      INFINALL_BASE: mock.base,
      INFINALL_CREDITS_BASE: mock.base,
      INFINALL_REFRESH: env.refresh ?? mock.refresh,
      INFINALL_EMAIL: env.email ?? mock.email,
      INFINALL_PASSWORD: env.password ?? mock.password,
      INFINALL_CODE: env.code ?? OTP_CODE,
      INFINALL_ROTATED: env.rotated ? "1" : "",
      INFINALL_IMAGE: env.image ? "1" : "",
      // the answer the mock gives, so a step can echo it back as its own
      // transcript would
      INFINALL_ANSWER: typeof env.answer === "string" ? env.answer : "Hello, world!",
      // the conversation store keeps its file here: a temp directory per
      // run, so one test's chats never leak into another's
      INFINALL_STATE_DIR: env.stateDir ?? mkdtempSync(join(tmpdir(), "infinall-state-")),
    }
    const child = spawn(process.execPath, [RUNNER.pathname, which], {
      env: fullEnv,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let out = ""
    let err = ""
    child.stdout.on("data", (c) => (out += c))
    child.stderr.on("data", (c) => (err += c))
    const code = await new Promise((resolve) => child.on("close", resolve))
    if (code !== 0) {
      throw new Error(`runner ${which} failed (exit ${code}): ${err || out}`)
    }
    return JSON.parse(out.trim().split("\n").filter(Boolean).pop())
  } finally {
    await mock.stop()
  }
}

test("the plugin loads, signs in and lists models", async () => {
  const got = await runOne({}, "load")
  assert.equal(got.provider, "infinall")
  assert.equal(got.name, "Infinall")
  assert.equal(got.method, "api")
  assert.ok(got.authorize === "success", got.authorizeError)
  assert.ok(got.models["claude-opus-5-5"], "the catalog lists the known model")
  assert.equal(got.models["claude-opus-5-5"].api.npm, "@ai-sdk/openai-compatible")
})

test("signing in logs in and leaves the catalog to the models hook", async () => {
  // A sign-in is the login alone: it mints a cookie and an access of this
  // plugin's own. Any other read in the login path could fail after the
  // cookie is set, and the person would be told the sign-in failed when it
  // stuck. So authorize makes exactly one upstream read and leaves the
  // catalog to the models hook.
  const got = await runOne({}, "authorize-only")
  assert.equal(got.authorize, "success", got.authorizeError)
  assert.ok(got.refresh, "the cookie is handed back for magpie to save")
  assert.ok(got.paths.includes("/api/v1/auth/login"), got.paths.join(", "))
  assert.ok(!got.paths.includes("/api/v1/auth/refresh"), `the login's own access went unused: ${got.paths.join(", ")}`)
  assert.ok(!got.paths.includes("/api/v1/chat/api/models"), `login read the catalog: ${got.paths.join(", ")}`)
})

test("a wrong password fails to authorize", async () => {
  const got = await runOne({ password: BAD_PASSWORD }, "load")
  assert.equal(got.authorize, "failed")
  assert.match(got.authorizeError, /邮箱或密码/)
})

test("an email code signs in without a password", async () => {
  const got = await runOne({}, "code")
  assert.deepEqual(got.prompts, ["email"], "only the email is asked up front")
  assert.equal(got.method, "code", "magpie is asked for the code mid-sign-in")
  assert.equal(got.url, "", "there is no page to open")
  assert.match(got.instructions, /test@example\.com/)
  assert.equal(got.result, "success", got.error)
  assert.ok(got.refresh, "the cookie is handed back for magpie to save")
  assert.ok(got.expires > Date.now())
  assert.equal(got.accountId, "test@example.com")
  assert.deepEqual(JSON.parse(got.verifyBody), { sessionId: OTP_SESSION, code: OTP_CODE })
  assert.ok(got.paths.includes("/api/v1/auth/identify"), got.paths.join(", "))
  assert.ok(
    got.paths.indexOf("/api/v1/auth/methods") >= 0 &&
      got.paths.indexOf("/api/v1/auth/methods") < got.paths.indexOf("/api/v1/auth/identify"),
    `the account is checked before a code is mailed: ${got.paths.join(", ")}`,
  )
  assert.ok(!got.paths.includes("/api/v1/auth/login"), "no password login was made")
  assert.ok(!got.paths.includes("/api/v1/auth/refresh"), `the verify's own access went unused: ${got.paths.join(", ")}`)
})

test("an email with no account is turned away before a code is mailed", async () => {
  // a code sign-in for an unknown address signs it up: a typo would be
  // kept as an empty account
  const got = await runOne({ email: "nobody@example.com" }, "code")
  assert.equal(got.result, "failed")
  assert.match(got.error, /还没有 Infinall 账户/)
  assert.ok(got.paths.includes("/api/v1/auth/methods"), got.paths.join(", "))
  assert.ok(!got.paths.includes("/api/v1/auth/identify"), `a code was mailed: ${got.paths.join(", ")}`)
})

test("an account that takes no code is told so", async () => {
  const got = await runOne({ email: GOOGLE_EMAIL }, "code")
  assert.equal(got.result, "failed")
  assert.match(got.error, /不支持邮箱验证码登录/)
  assert.ok(!got.paths.includes("/api/v1/auth/identify"), got.paths.join(", "))
})

test("a pasted code is read without its spaces", async () => {
  const got = await runOne({ code: ` ${OTP_CODE.slice(0, 3)} ${OTP_CODE.slice(3)}\n` }, "code")
  assert.equal(got.result, "success", got.error)
})

test("a wrong email code fails with the reason", async () => {
  const got = await runOne({ code: "000000" }, "code")
  assert.equal(got.result, "failed")
  assert.match(got.error, /验证码不正确/)
})

test("a code that isn't six digits is turned away before it is sent", async () => {
  const got = await runOne({ code: "12ab" }, "code")
  assert.equal(got.result, "failed")
  assert.match(got.error, /6 位数字/)
  assert.ok(!got.paths.includes("/api/v1/auth/verify"), got.paths.join(", "))
})

test("a login that hands the cookie back in the body still signs in", async () => {
  // Infinall answers with a Set-Cookie; a login that puts the token in the
  // body instead is the same sign-in, and failing on the shape of the
  // answer would report a working password as wrong.
  const got = await runOne({ tokenInBody: true }, "authorize-only")
  assert.equal(got.authorize, "success", got.authorizeError)
  assert.ok(got.refresh, "the token from the body is kept as the cookie")
})

test("a rotated refresh_token is kept on renewal", async () => {
  const got = await runOne({ rotated: true }, "refresh")
  assert.equal(got.renewed, true)
  assert.match(got.refresh, /^rotated-/, "kept the rotated cookie")
  assert.ok(got.expires > Date.now())
})

test("renewing again with a stale auth snapshot keeps the rotated cookie", async () => {
  const got = await runOne({ rotated: true }, "refresh-twice")
  assert.equal(got.renewed, true)
  assert.match(got.refresh, /^rotated-/)
})

test("a 5xx on the model list is asked about once more", async () => {
  // the upstream answers 500 now and then on a healthy request
  const got = await runOne({ failOnce: ["/api/v1/chat/api/models"] }, "load")
  assert.ok(got.models["claude-opus-5-5"], "the catalog arrives on the second look")
})

test("a cookie already spent is answered with the one that replaced it", async () => {
  // magpie renews through a fresh getAuth closure each time, and hands it
  // the cookie it saved last — which a request already spent. Presenting a
  // spent cookie again is a 401 that signs the account out for good.
  const got = await runOne({ rotated: true }, "stale-cookie")
  assert.ok(got.first, "the first renewal rotated the cookie")
  assert.equal(got.second, got.first, "the second is handed the live cookie, not the spent one")
  assert.equal(got.refreshes, 1, "the spent cookie was not presented again")
})

test("a run that answers nothing is a failure, not an empty reply", async () => {
  // a completed reply with nothing in it reads as a broken turn up the
  // stack, so it is reported as one here, naming the model
  const got = await runOne({ answer: "" }, "chat")
  assert.match(got.error, /没有返回任何内容/, "the stream is broken, not completed empty")
  assert.match(got.error, /claude-opus-5-5/)
})

// said joins the answer out of an OpenAI SSE stream, the way a client reads
// it: the text arrives in deltas now, not in one piece.
function said(body) {
  return body
    .split("\n")
    .filter((line) => line.startsWith("data: {") && line.includes('"content"'))
    .map((line) => JSON.parse(line.slice(6)).choices[0].delta.content ?? "")
    .join("")
}

test("a look at the run that was throttled is waited out, not failed", async () => {
  // the account's request budget is shared with the app in a browser tab:
  // a 429 while following a run must not lose the answer
  const got = await runOne({ throttleRun: true }, "chat")
  assert.equal(got.status, 200)
  assert.equal(said(got.text), "Hello, world!", "the answer still arrives whole")
})

test("an answer written while the reader watches arrives whole", async () => {
  // the run's record grows as it writes: every look shows a little more,
  // and only the part not handed on yet is passed along
  const got = await runOne({ grows: true }, "chat")
  assert.equal(got.status, 200)
  assert.equal(said(got.text), "Hello, world!", "the answer arrives once, in its parts")
  const parts = got.text.split("\n").filter((line) => line.startsWith("data: {") && line.includes('"content"'))
  assert.ok(parts.length > 1, "it was handed on as it was written, not in one piece")
})

test("loader.fetch streams an OpenAI chat completion", async () => {
  const got = await runOne({}, "chat")
  assert.equal(got.status, 200)
  assert.match(got.text, /data: /, "streams OpenAI chunks")
  assert.match(got.text, /claude-opus-5-5/, "routes the model")
  assert.equal(said(got.text), "Hello, world!", "the answer's text arrives")
})

test("a fenced tool call comes back as an OpenAI tool_call", async () => {
  const answer = 'Sure.\n```tool_call\n{"name":"read_file","arguments":{"path":"/etc/hostname"}}\n```'
  const got = await runOne({ answer }, "tools")
  assert.equal(got.status, 200)
  assert.match(got.text, /"tool_calls"/, "the call is a tool_call delta")
  assert.match(got.text, /"name":"read_file"/)
  assert.match(got.text, /"arguments":"\{\\"path\\"/, "the arguments travel as a JSON string")
  assert.match(got.text, /"finish_reason":"tool_calls"/)
  assert.ok(!got.text.includes("```tool_call"), "the fenced block is not also answer text")
  assert.match(got.chatRequest.body, /tool protocol/, "the model is told how to call")
  assert.match(got.chatRequest.body, /read_file/)
})

test("a truncated call is retried before any tools reach the client", async () => {
  const truncated = '```tool_call\n{"name":"read_file","arguments":{"path":"unfinished'
  const complete = '```tool_call\n{"name":"read_file","arguments":{"path":"docs/```notes.md"}}\n```'
  const got = await runOne({ answer: [truncated, complete] }, "tools")
  const chunks = got.text.split("\n").filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(6)).choices[0])
  const calls = chunks.flatMap((choice) => choice.delta?.tool_calls ?? [])
  assert.deepEqual(calls.map((call) => JSON.parse(call.function.arguments)), [{ path: "docs/```notes.md" }])
  assert.equal(chunks.at(-1).finish_reason, "tool_calls")
  assert.doesNotMatch(got.text, /unfinished|```tool_call/)

  const failed = await runOne({ answer: truncated }, "tools")
  assert.match(failed.error, /complete tool call after retrying/)
  assert.equal(failed.text, "")
})

test("a long tool call is emitted once the growing run is complete", async () => {
  const path = `${"folder/".repeat(1000)}note.md`
  const answer = `\`\`\`tool_call\n${JSON.stringify({ name: "read_file", arguments: { path } })}\n\`\`\``
  const got = await runOne({ answer, grows: true }, "tools")
  const choices = got.text.split("\n").filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(6)).choices[0])
  const calls = choices.flatMap((choice) => choice.delta?.tool_calls ?? [])
  assert.deepEqual(calls.map((call) => JSON.parse(call.function.arguments)), [{ path }])
  assert.equal(said(got.text), "")
  assert.equal(choices.at(-1).finish_reason, "tool_calls")
})

test("the chat request carries the multipart fields", async () => {
  const got = await runOne({}, "multipart")
  assert.ok(got.chatRequest, "the chat POST was made")
  assert.match(got.chatRequest.body, /name="message"/)
  assert.match(got.chatRequest.body, /hello/)
  assert.match(got.chatRequest.body, /name="model"/)
  assert.match(got.chatRequest.body, /claude-opus-5-5/)
})

test("the turns of one chat continue one conversation", async () => {
  const got = await runOne({}, "thread")
  assert.equal(got.ids.length, 7, "seven turns were sent")
  assert.ok(got.ids[0], "the first turn names a conversation it opened")
  assert.equal(got.ids[1], got.ids[0], "an echoed transcript continues it even under another chat id")
  assert.equal(got.ids[2], got.ids[0], "a one-message turn is tied to it by its chat id alone")
  assert.notEqual(got.ids[3], got.ids[0], "another chat opens its own conversation")
  assert.notEqual(got.ids[4], got.ids[0], "a subagent's turn is its own thread, not the chat's conversation")
  assert.equal(got.ids[6], got.ids[5], "magpie's conversation header names the chat, over the session id the client sent")
  assert.notEqual(got.ids[5], got.ids[0], "and it is that conversation, not another one")
})

test("the usage card reads the account's credit", async () => {
  const got = await runOne({}, "usage")
  assert.ok(got.usage.user, "the card names the account")
  assert.equal(got.usage.balance, "1,000 credits", "the balance is the account's total, under the card's own field")
  assert.equal(got.usage.credits, undefined, "no field the card does not read")
  const [window] = got.usage.windows ?? []
  assert.ok(window, "a window routing can read")
  assert.equal(window.limit, 1500, "the grants are the limit")
  assert.equal(window.amount, 500, "the credit spent")
  assert.equal(window.used, 33.33, "used is a share, not a count")
  assert.ok(!got.usage.error, got.usage.error)
})

test("the image catalog is listed alongside the chat models", async () => {
  const got = await runOne({ image: true }, "image")
  assert.ok(got.models["gpt-image-2"], "the image model is listed")
})
