// Answer shapes the upstream may use that the happy path does not: a
// rotated refresh_token handed back in the body, a run id under another key,
// and the words a rejected access is reported with.
//
// BASE is read when the modules load, so the mock is up and INFINALL_BASE
// set before they are imported.

import { test, after } from "node:test"
import assert from "node:assert/strict"
import { startMock } from "./mock.mjs"

const mock = await startMock()
process.env.INFINALL_BASE = mock.base
const { makeSession } = await import("../src/session.mjs")
const { runChat } = await import("../src/chat.mjs")
after(() => mock.stop())

test("a refresh_token rotated in the body is kept, and renews again", async () => {
  mock.setRotated(true)
  mock.setRotateInBody(true)
  try {
    const first = makeSession(() => ({ type: "oauth", refresh: mock.refresh, access: "", expires: 0 }))
    const got = await first.now()
    assert.ok(got.access, "the renewal bought an access")
    assert.match(got.refresh ?? "", /^rotated-/, "the rotated cookie from the body is handed back")

    // the next process starts from what magpie saved: the rotated cookie
    const next = makeSession(() => ({ type: "oauth", refresh: got.refresh, access: "", expires: 0 }))
    const again = await next.now()
    assert.ok(again.access, "the kept cookie still renews")
  } finally {
    mock.setRotateInBody(false)
    mock.setRotated(false)
  }
})

test("a run named runId instead of run_id is still followed", async () => {
  mock.setRunIdKey("runId")
  try {
    const got = await runChat({ access: "mock-access", message: "hi", model: "m", conversationId: "conversation-runid" })
    assert.equal(got.status, "done")
    assert.ok(got.text)
  } finally {
    mock.setRunIdKey("run_id")
  }
})

test("a chat turned away names the access token, not the refresh_token", async () => {
  await assert.rejects(
    runChat({ access: "", message: "hi", model: "m", conversationId: "conversation-401" }),
    (err) => {
      assert.match(err.message, /access token 无效或已过期/)
      assert.doesNotMatch(err.message, /refresh_token/)
      assert.equal(err.signIn, "expired", "the fetch layer still renews and retries")
      return true
    },
  )
})
