// A run's life upstream: a run the plugin gives up on is stopped, not left
// live in the conversation for the next turn to queue behind.
//
// BASE is read when chat.mjs loads, so the mock is up and INFINALL_BASE set
// before it is imported.

import { test, after } from "node:test"
import assert from "node:assert/strict"
import { startMock } from "./mock.mjs"

const mock = await startMock()
process.env.INFINALL_BASE = mock.base
const { runChat, liveRun, stopRun } = await import("../src/chat.mjs")
after(() => mock.stop())

const ACCESS = "mock-access"
const stops = () => mock.requests.filter((r) => r.method === "POST" && /\/runs\/[^/]+\/stop$/.test(r.path))
const live = async () => (await (await fetch(`${mock.base}/api/v1/chat/api/runs`)).json()).runs

test("a run the caller gives up on is stopped upstream", async () => {
  mock.setHangs(true)
  try {
    const before = stops().length
    const ctl = new AbortController()
    setTimeout(() => ctl.abort(), 400)
    await assert.rejects(runChat({ access: ACCESS, message: "hi", model: "m", conversationId: "conversation-hang", signal: ctl.signal }))
    assert.equal(stops().length, before + 1)
    assert.deepEqual(await live(), [])
  } finally {
    mock.setHangs(false)
  }
})

test("a run that finished is not stopped", async () => {
  const before = stops().length
  const got = await runChat({ access: ACCESS, message: "hi", model: "m", conversationId: "conversation-ok" })
  assert.equal(got.status, "done")
  assert.equal(stops().length, before)
})

test("liveRun finds the conversation's run going now", async () => {
  mock.setHangs(true)
  try {
    const ctl = new AbortController()
    const task = runChat({ access: ACCESS, message: "hi", model: "m", conversationId: "conversation-live", signal: ctl.signal })
    await new Promise((r) => setTimeout(r, 200))
    const id = await liveRun(ACCESS, "conversation-live")
    assert.match(id, /^run-/)
    assert.equal(await liveRun(ACCESS, "conversation-other"), "")
    ctl.abort()
    await assert.rejects(task)
    assert.equal(await liveRun(ACCESS, "conversation-live"), "")
  } finally {
    mock.setHangs(false)
  }
})

test("stopRun never throws, even with nowhere to send it", async () => {
  assert.equal(await stopRun(ACCESS, ""), false)
  assert.equal(await stopRun(ACCESS, "run-unknown"), true)
})
