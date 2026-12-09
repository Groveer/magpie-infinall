// The system prompt goes upstream once per conversation: on the turn that
// opens it and whenever it changes, not folded into every turn's message.
//
// BASE is read when chat.mjs loads, so the mock is up and INFINALL_BASE set
// before translate.mjs is imported.

import { test, after } from "node:test"
import assert from "node:assert/strict"
import { startMock } from "./mock.mjs"

const mock = await startMock()
process.env.INFINALL_BASE = mock.base
const { translateCompletion } = await import("../src/translate.mjs")
const { createConversationStore } = await import("../src/conversations.mjs")
after(() => mock.stop())

// field reads one multipart field off a chat POST the mock saw
const field = (body, name) =>
  String(body ?? "").match(new RegExp(`name="${name}"\\r\\n\\r\\n([\\s\\S]*?)\\r\\n--`))?.[1] ?? ""
const posts = () => mock.requests.filter((r) => r.method === "POST" && r.path.endsWith("/chat/api/chat"))

const store = createConversationStore()
async function ask(messages) {
  const before = posts().length
  const res = await translateCompletion({
    json: { model: "claude-opus-5-5", messages, stream: false },
    access: "mock-access",
    account: "someone@example.com",
    conversations: store,
  })
  const body = await res.json()
  const sent = posts().slice(before)
  assert.equal(sent.length, 1)
  return {
    answer: body.choices[0].message.content,
    message: field(sent[0].body, "message"),
    history: JSON.parse(field(sent[0].body, "history") || "[]"),
    conversation: field(sent[0].body, "conversation_id"),
  }
}

test("the system prompt is sent on the first turn and when it changes, not on every turn", async () => {
  const A = "SYSTEM-A: be terse."
  const B = "SYSTEM-B: be terse, new tools."
  const u1 = { role: "user", content: "first question" }
  const u2 = { role: "user", content: "second question" }
  const u3 = { role: "user", content: "third question" }

  const t1 = await ask([{ role: "system", content: A }, u1])
  assert.ok(t1.message.startsWith(A), "the opening turn carries the system prompt")

  const a1 = { role: "assistant", content: t1.answer }
  const t2 = await ask([{ role: "system", content: A }, u1, a1, u2])
  assert.equal(t2.conversation, t1.conversation)
  assert.equal(t2.message, "second question", "an unchanged system prompt is not repeated")
  assert.ok(t2.history[0].content.startsWith(A), "the history still has it, on the turn that brought it")
  assert.ok(t2.history[0].content.endsWith("first question"))

  const a2 = { role: "assistant", content: t2.answer }
  const t3 = await ask([{ role: "system", content: B }, u1, a1, u2, a2, u3])
  assert.equal(t3.conversation, t1.conversation)
  assert.ok(t3.message.startsWith(B), "a changed system prompt is sent again")
  assert.ok(t3.message.endsWith("third question"))
  assert.equal(t3.history[0].content, "first question")

  const a3 = { role: "assistant", content: t3.answer }
  const t4 = await ask([{ role: "system", content: B }, u1, a1, u2, a2, u3, a3, { role: "user", content: "fourth" }])
  assert.equal(t4.message, "fourth", "and then not again while it stays")
})
