// The conversation store: one upstream conversation per chat, continued by
// the transcript the next request echoes back.
//
// The chain is a hash of the transcript, so a test reads it as a client
// would: send messages, get an answer, send them again with the answer
// appended.

import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  chainHashes,
  conversationScope,
  createConversationStore,
  replyMessage,
  resolveConversation,
  rememberConversation,
} from "../src/conversations.mjs"

const ANSWER = "Hello, world!"
const scope = conversationScope("someone@example.com", "claude-opus-5-5")

let minted = 0
// turn sends a transcript as a client does, and records the answer: it
// returns the conversation id the plugin would use for that turn.
function turn(store, messages, { sessionKey = "", scope: s = scope, answer = ANSWER } = {}) {
  const resolved = resolveConversation({ store, scope: s, messages, sessionKey })
  const conversationId = resolved.conversationId || `conversation-${++minted}`
  rememberConversation({
    store,
    scope: s,
    messages,
    reply: replyMessage(answer),
    conversationId,
    sessionKey,
  })
  return { conversationId, claimed: resolved.claimed }
}

const user = (content) => ({ role: "user", content })
const assistant = (content) => ({ role: "assistant", content })
const tempFile = () => join(mkdtempSync(join(tmpdir(), "infinall-convo-")), "conversations.json")

// until polls for the state a debounced write is meant to reach, instead of
// sleeping a fixed span that a loaded machine can outrun.
async function until(file, pred, what) {
  for (let i = 0; i < 150; i++) {
    let text = ""
    try {
      text = readFileSync(file, "utf8")
    } catch {
      // not written yet
    }
    if (pred(text)) return text
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`the file never showed ${what}`)
}

test("the next turn of a transcript continues its conversation", () => {
  const store = createConversationStore()
  const first = turn(store, [user("hi")])
  const second = turn(store, [user("hi"), assistant(ANSWER), user("again")])
  assert.equal(second.conversationId, first.conversationId)
  const third = turn(store, [user("hi"), assistant(ANSWER), user("again"), assistant(ANSWER), user("and again")])
  assert.equal(third.conversationId, first.conversationId)
})

test("a brand-new request is tied to its chat by the session header", () => {
  // a subagent or a fresh client sends one message with no history: only
  // the chat's own id says it belongs to a conversation already open
  const store = createConversationStore()
  const first = turn(store, [user("hi")], { sessionKey: "chat-a" })
  const fresh = turn(store, [user("an unrelated question")], { sessionKey: "chat-a" })
  assert.equal(fresh.conversationId, first.conversationId)

  const other = turn(store, [user("an unrelated question")], { sessionKey: "chat-b" })
  assert.notEqual(other.conversationId, first.conversationId)
})

test("another account or another model opens its own conversation", () => {
  const store = createConversationStore()
  turn(store, [user("hi")])
  const elsewhere = turn(store, [user("hi"), assistant(ANSWER), user("again")], {
    scope: conversationScope("other@example.com", "claude-opus-5-5"),
  })
  assert.ok(elsewhere.conversationId.startsWith("conversation-"))
  const otherModel = turn(store, [user("hi"), assistant(ANSWER), user("again")], {
    scope: conversationScope("someone@example.com", "gpt-6.2-astra"),
  })
  assert.notEqual(otherModel.conversationId, elsewhere.conversationId)
})

test("an entry is claimed once, and a failed turn can put it back", () => {
  const store = createConversationStore()
  const first = turn(store, [user("hi")])
  const transcript = [user("hi"), assistant(ANSWER), user("again")]

  const claimed = resolveConversation({ store, scope, messages: transcript })
  assert.equal(claimed.conversationId, first.conversationId)
  assert.ok(claimed.claimed, "the entry taken for reuse is reported")

  // two requests racing the same transcript must not both append to it
  const again = resolveConversation({ store, scope, messages: transcript })
  assert.equal(again.conversationId, "")

  // the turn failed before committing: the claim goes back
  store.restore(claimed.claimed.key, claimed.claimed.entry)
  const retried = resolveConversation({ store, scope, messages: transcript })
  assert.equal(retried.conversationId, first.conversationId)
})

test("a compacted transcript is still recognised by its anchors", () => {
  const store = createConversationStore()
  const long = [user("one"), assistant("two"), user("three"), assistant("four"), user("five")]
  const first = turn(store, long)

  // the client dropped everything before the last three messages, so the
  // hash chain no longer meets ours; the reply echo and the three
  // messages before it are position independent
  const compacted = [...long.slice(-3), assistant(ANSWER), user("six")]
  const next = turn(store, compacted)
  assert.equal(next.conversationId, first.conversationId)
})

test("an entry older than the ttl is not reused", () => {
  let clock = 0
  const store = createConversationStore({ ttlMs: 1000, now: () => clock })
  const first = turn(store, [user("hi")])
  clock = 2000
  const next = turn(store, [user("hi"), assistant(ANSWER), user("again")])
  assert.notEqual(next.conversationId, first.conversationId)
})

test("the store is bounded: the oldest entry is evicted first", () => {
  const store = createConversationStore({ max: 2 })
  const a = turn(store, [user("a")])
  const b = turn(store, [user("b")])
  turn(store, [user("c")])
  assert.equal(store.size, 2)
  const again = turn(store, [user("a"), assistant(ANSWER), user("more")])
  assert.notEqual(again.conversationId, a.conversationId, "the oldest entry is gone")
  const still = turn(store, [user("c"), assistant(ANSWER), user("more")])
  assert.notEqual(still.conversationId, b.conversationId)
  assert.ok(still.conversationId)
})

test("the store is read back from its file, and keeps no message text", async () => {
  const file = tempFile()
  const first = turn(createConversationStore({ file }), [user("hi")])
  const written = await until(file, (text) => text.includes(first.conversationId), "its conversation")
  assert.doesNotMatch(written, /hi/, "only hashes and ids are stored")

  const reopened = createConversationStore({ file })
  const next = turn(reopened, [user("hi"), assistant(ANSWER), user("again")])
  assert.equal(next.conversationId, first.conversationId)
})

test("the chat's own id is hashed, not stored as it came in", async () => {
  const file = tempFile()
  const first = turn(createConversationStore({ file }), [user("hi")], { sessionKey: "chat-a" })
  const written = await until(file, (text) => text.includes(first.conversationId), "its conversation")
  assert.doesNotMatch(written, /chat-a/, "a client names its session; the file holds a hash")
})

test("a file holding more than the bound is trimmed on the way in", () => {
  const file = tempFile()
  const entries = {}
  for (let i = 0; i < 10; i++) entries[`key-${i}`] = { conversationId: `conversation-${i}`, at: Date.now() }
  writeFileSync(file, JSON.stringify({ entries }))
  assert.equal(createConversationStore({ file, max: 3 }).size, 3)
})

test("two stores on one file keep each other's conversations", async () => {
  const file = tempFile()
  const one = createConversationStore({ file })
  const two = createConversationStore({ file })
  const a = turn(one, [user("hi")])
  const b = turn(two, [user("elsewhere")])
  // a whole-file snapshot would leave only the later writer's entry
  await until(
    file,
    (text) => text.includes(a.conversationId) && text.includes(b.conversationId),
    "both conversations",
  )
})

// entryKeys reads the file as the store does: the claims section holds the
// keys that were used, so only the entries section says what is on offer.
function entryKeys(text) {
  try {
    return Object.keys(JSON.parse(text).entries ?? {})
  } catch {
    return []
  }
}

test("a claim is written down, so a reloaded store does not hand it out again", async () => {
  const file = tempFile()
  const one = createConversationStore({ file })
  const first = turn(one, [user("hi")])
  await until(file, (text) => text.includes(first.conversationId), "the first turn")

  const claimed = turn(one, [user("hi"), assistant(ANSWER), user("again")])
  assert.ok(claimed.claimed, "the second turn claims the first turn's entry")
  await until(file, (text) => !entryKeys(text).includes(claimed.claimed.key), "the claim")

  const reopened = createConversationStore({ file })
  assert.equal(reopened.has(claimed.claimed.key), false, "a used entry is not handed out again")
})

test("a store that loaded before a claim still honours it", async () => {
  const file = tempFile()
  const one = createConversationStore({ file })
  const first = turn(one, [user("hi")])
  await until(file, (text) => text.includes(first.conversationId), "the first turn")

  const two = createConversationStore({ file }) // holds the entry, from before the claim
  const claimed = turn(one, [user("hi"), assistant(ANSWER), user("again")])
  await until(file, (text) => !entryKeys(text).includes(claimed.claimed.key), "the claim")

  two.set("marker", { conversationId: "conversation-marker" })
  const written = await until(file, (text) => text.includes("conversation-marker"), "the other store's write")
  assert.ok(!entryKeys(written).includes(claimed.claimed.key), "its copy does not resurrect the used entry")
  assert.ok(entryKeys(written).includes("marker"), "and its own entry is kept")
})

test("the chain is prefix-stable: appending a message keeps earlier hashes", () => {
  const a = chainHashes(scope, [user("one"), assistant("two")])
  const b = chainHashes(scope, [user("one"), assistant("two"), user("three")])
  assert.deepEqual(b.slice(0, a.length), a)
  assert.equal(b.length, a.length + 1)
})

test("a system prompt that changes every turn does not break the chain", () => {
  const store = createConversationStore()
  const first = [
    { role: "system", content: "prompt at 10:00, cwd /a" },
    { role: "user", content: "hi" },
  ]
  const r1 = resolveConversation({ store, scope, messages: first })
  assert.equal(r1.conversationId, "")
  rememberConversation({ store, scope, messages: first, reply: replyMessage(ANSWER), conversationId: "conversation-sys" })

  const second = [
    { role: "system", content: "prompt at 10:05, cwd /b, new tools" },
    { role: "user", content: "hi" },
    { role: "assistant", content: ANSWER },
    { role: "user", content: "and then?" },
  ]
  const r2 = resolveConversation({ store, scope, messages: second })
  assert.equal(r2.conversationId, "conversation-sys")
})

test("a conversation with a run going is not handed to a second request", () => {
  const store = createConversationStore()
  const first = [{ role: "user", content: "hi" }]
  rememberConversation({ store, scope, messages: first, reply: replyMessage(ANSWER), conversationId: "conversation-busy", sessionKey: "chat-busy" })
  const next = [...first, { role: "assistant", content: ANSWER }, { role: "user", content: "more" }]

  const release = store.hold("conversation-busy")
  assert.equal(store.busy("conversation-busy"), true)
  // neither the chain nor the chat's own id lands a second run in it
  const during = resolveConversation({ store, scope, messages: next, sessionKey: "chat-busy" })
  assert.equal(during.conversationId, "")
  const beside = resolveConversation({ store, scope, messages: [{ role: "user", content: "title?" }], sessionKey: "chat-busy" })
  assert.equal(beside.conversationId, "")

  release()
  release() // a second release does nothing
  assert.equal(store.busy("conversation-busy"), false)
  const after = resolveConversation({ store, scope, messages: next, sessionKey: "chat-busy" })
  assert.equal(after.conversationId, "conversation-busy")
})

test("chat.headers hands magpie's conversation to our own fetch, for infinall only", async () => {
  const { default: InfinallPlugin } = await import("../src/index.mjs")
  const hooks = await InfinallPlugin({}, {})
  const ask = async (providerID, sessionID) => {
    const out = { headers: {} }
    await hooks["chat.headers"]({ sessionID, message: { model: { providerID } } }, out)
    return out.headers
  }
  assert.deepEqual(await ask("infinall", "magpie-abc"), { "x-infinall-chat": "magpie-abc" })
  assert.deepEqual(await ask("infinall-plugin", "magpie-abc"), { "x-infinall-chat": "magpie-abc" })
  assert.deepEqual(await ask("openai", "magpie-abc"), {})
  assert.deepEqual(await ask("infinall", ""), {})
})
