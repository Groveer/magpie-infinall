// Keeping one upstream conversation across a chat's turns.
//
// An OpenAI client resends the whole transcript on every request, while the
// app groups runs under a `conversation_id` the client picks. Minting a new
// id per request made every turn a brand-new conversation in the app — and
// creating conversations is what the account's request budget is counted
// against, which is how a busy turn ended in 429s. A request is recognised
// as the continuation of a conversation we answered by hashing its message
// chain:
//
//   scope = H(account, model)
//   key   = H(chain hash of m1…mk, our reply)
//
// A later request whose messages start with exactly that prefix continues
// the same conversation. Anything else (edited or branched history, a
// different model or account, an expired or evicted entry) starts a fresh
// one. Entries are claimed when used, so a retry never replays a turn.
//
// Only hashes, conversation ids and anchors are kept — never message text,
// and never a client's header value as it came in. The store is memory
// first, with an on-disk copy because a plugin host reload (a plugin
// update, a host recycled for memory, the next start after a reboot) would
// otherwise drop every cached conversation.

import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { homedir } from "node:os"

// 24h idle TTL: real agent sessions pause far longer than half an hour
// between turns. LRU cap keeps the file bounded.
export const CONVERSATION_DEFAULTS = Object.freeze({ ttlMs: 24 * 60 * 60 * 1000, max: 200 })

const sha = (s) => createHash("sha256").update(s).digest("hex")
const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim()

// textOf reads a message's content the way the OpenAI shape allows it:
// a string, or a list of parts of which the text ones count.
export function textOf(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content.map((p) => (p?.type === "text" ? p.text ?? "" : p?.text ?? "")).join("")
  }
  return content === null || content === undefined ? "" : String(content)
}

// canonRole folds the legacy "function" role into "tool".
export function canonRole(role) {
  const r = String(role ?? "").toLowerCase()
  return r === "function" ? "tool" : r
}

// canonMessage is one message's identity. Arguments are left out of an
// assistant call (clients re-serialise them), and call ids are left out too:
// a gateway may rewrite them between the reply it saw and the transcript it
// sends back, and an id we minted is transport state, not conversation text.
export function canonMessage(m) {
  if (!m) return ""
  const role = canonRole(m.role)
  if (role === "assistant") {
    const calls = (Array.isArray(m.tool_calls) ? m.tool_calls : [])
      .map((c) => String(c?.function?.name ?? c?.name ?? "").toLowerCase())
      .join(",")
    return `assistant|${norm(textOf(m.content))}|${calls}`
  }
  if (role === "tool") return `tool|${norm(textOf(m.content))}`
  return `${role}|${norm(textOf(m.content))}`
}

// replyMessage is the assistant turn as we answered it: hashing our reply
// the same way the client echoes it is what lets the next request match.
export function replyMessage(text, calls = []) {
  const m = { role: "assistant", content: text ?? "" }
  if (Array.isArray(calls) && calls.length) {
    m.tool_calls = calls.map((c) => ({
      id: c.id,
      type: "function",
      function: {
        name: c.name ?? c?.function?.name,
        arguments: c.arguments ?? c?.function?.arguments ?? "{}",
      },
    }))
  }
  return m
}

// conversationScope namespaces a chain by account and model: switching
// account or model starts a new conversation instead of splicing into a
// conversation that was another context.
export function conversationScope(account, model) {
  return sha(`infinall|${sha(`account:${norm(account)}`)}|${norm(model)}`)
}

// counted says whether a message is part of the conversation's identity.
// System (and developer) prompts are not: an agent rebuilds its prompt every
// turn (the date, the working directory, the tools it has now), and a chain
// that hashed it broke on every turn — each one a new upstream conversation.
const UNCOUNTED = new Set(["system", "developer"])
export const counted = (m) => !UNCOUNTED.has(canonRole(m?.role))

// chainHashes is h[k] = hash of the first k messages under a scope
// (h[0] = scope). Prefix-stable: an appended turn keeps every earlier hash.
// A message that isn't counted keeps the hash before it, so h stays indexed
// by position in messages.
export function chainHashes(scope, messages) {
  const h = [scope]
  for (const m of messages ?? []) {
    const prev = h[h.length - 1]
    h.push(counted(m) ? sha(`${prev}\n${canonMessage(m)}`) : prev)
  }
  return h
}

export const extendHash = (prev, m) => sha(`${prev}\n${canonMessage(m)}`)

// Fuzzy anchors survive a client that compacts or rewrites old history:
// our last reply's echo plus the messages right before it are position
// independent, so they identify the conversation even when the chain broke.
export const replyAnchor = (scope, reply) => sha(`${scope}|reply|${canonMessage(reply)}`)
export const tailAnchor = (scope, msgs) =>
  sha(`${scope}|tail|${(msgs ?? []).map(canonMessage).join("\n")}`)

// tailOf is up to three counted messages right before index end: what the
// tail anchor is taken over, both when it is kept and when it is matched.
export const tailOf = (messages, end) => (messages ?? []).slice(0, end).filter(counted).slice(-3)

const RESUMABLE = new Set(["user", "tool"])

// findContinuation returns the newest cached entry this conversation
// extends, as { index, key, entry, delta }. The delta is the tail after the
// matched assistant turn — what the client added since we answered.
export function findContinuation(store, hashes, convo = []) {
  for (let i = convo.length - 1; i >= 1; i--) {
    if (canonRole(convo[i - 1]?.role) !== "assistant") continue
    if (!store.has?.(hashes[i])) continue
    const delta = convo.slice(i)
    if (!delta.length || delta.some((m) => !RESUMABLE.has(canonRole(m.role)) && counted(m))) continue
    const entry = store.take(hashes[i])
    if (!entry) continue
    // a conversation with a run going now is not one to send another to
    if (store.busy?.(entry.conversationId)) {
      store.restore(hashes[i], entry)
      continue
    }
    return { index: i, key: hashes[i], entry, delta }
  }
  return undefined
}

// lastAssistant is the index of the newest assistant message, or -1.
function lastAssistant(convo) {
  for (let i = convo.length - 1; i >= 0; i--) {
    if (canonRole(convo[i]?.role) === "assistant") return i
  }
  return -1
}

// sessKey names the entry a chat's own id keeps. The id itself is hashed:
// a gateway's session id is the client's to name, and the stored file holds
// hashes and conversation ids only.
const sessKey = (scope, sessionKey) => `sess:${scope}:${sha(sessionKey)}`

// resolveConversation picks which upstream conversation this request
// continues:
//
//   1. the strict hash chain — the client appended to a conversation we
//      answered (the normal case);
//   2. the fuzzy anchor — the client rewrote old history (compaction,
//      rewind), so the chain broke but our reply echo survives;
//   3. the session key — the gateway stamps every request of one chat with
//      a stable id (magpie's x-magpie-session, pi's own affinity headers),
//      which is trusted when neither content match can be made.
//
// It returns { conversationId, claimed, hashes, scope }; conversationId is
// "" when this is a fresh conversation and the caller must mint one.
// claimed is the entry taken for reuse, so a failed turn can put it back.
export function resolveConversation({ store, scope, messages = [], sessionKey = "" }) {
  const hashes = chainHashes(scope, messages)
  if (!store) return { conversationId: "", claimed: undefined, hashes, scope }

  const strict = findContinuation(store, hashes, messages)
  if (strict) {
    return {
      conversationId: strict.entry.conversationId,
      claimed: { key: strict.key, entry: strict.entry },
      hashes,
      scope,
    }
  }

  // fuzzy: anchor on our last reply echo and the (counted) messages before it
  const a = lastAssistant(messages)
  const tail = a >= 1 ? tailOf(messages, a) : []
  if (tail.length) {
    const rk = replyAnchor(scope, messages[a])
    const tk = tailAnchor(scope, tail)
    const hit = store.findEntry?.(
      (e) => e.replyKey === rk && e.tailKey === tk && !store.busy?.(e.conversationId),
    )
    if (hit) {
      const delta = messages.slice(a + 1)
      if (delta.length && delta.every((m) => RESUMABLE.has(canonRole(m.role)) || !counted(m))) {
        store.take(hit.key)
        return {
          conversationId: hit.entry.conversationId,
          claimed: { key: hit.key, entry: hit.entry },
          hashes,
          scope,
        }
      }
    }
  }

  // last resort: the chat's own id (a gateway session, or a subagent's)
  if (sessionKey) {
    const sk = sessKey(scope, sessionKey)
    const entry = store.take(sk)
    if (entry && store.busy?.(entry.conversationId)) {
      // the chat's conversation has a run going (a request sent beside the
      // turn, or a turn the chain already placed there): a second run in it
      // would cut the first off, and its record would read 404
      store.restore(sk, entry)
    } else if (entry) {
      return { conversationId: entry.conversationId, claimed: { key: sk, entry }, hashes, scope }
    }
  }

  return { conversationId: "", claimed: undefined, hashes, scope }
}

// rememberConversation records where this conversation stands, so the next
// request (whose transcript echoes our reply) continues it. A session-keyed
// entry is rewritten every turn: aggressive client-side compaction cannot
// cut it loose from the chat.
//
// systemKey (systemKeyOf) is the system prompt the conversation already
// has upstream: the next turn leaves it out of its message when it has not
// changed, so it is not repeated on every turn of the chat.
export function rememberConversation({ store, scope, messages = [], reply, conversationId, sessionKey = "", systemKey = "" }) {
  if (!store || !conversationId) return
  const hashes = chainHashes(scope, messages)
  const key = extendHash(hashes[hashes.length - 1], reply)
  store.set(key, {
    conversationId,
    replyKey: replyAnchor(scope, reply),
    tailKey: tailAnchor(scope, tailOf(messages, messages.length)),
    systemKey: systemKey || undefined,
  })
  if (sessionKey) store.set(sessKey(scope, sessionKey), { conversationId, systemKey: systemKey || undefined })
}

// systemKeyOf names a system prompt by its hash, so the store can tell
// whether it changed without keeping its text. "" is no system prompt.
export const systemKeyOf = (system) => (system ? sha(`system|${system}`) : "")

// defaultStateDir is where the on-disk copy lives. INFINALL_STATE_DIR
// overrides it (tests point it at a temp directory).
export function defaultStateDir() {
  const override = (process.env.INFINALL_STATE_DIR ?? "").trim()
  if (override) return override
  const home = homedir()
  if (process.platform === "win32") {
    return join(process.env.APPDATA || join(home, "AppData", "Roaming"), "magpie-infinall")
  }
  if (process.platform === "darwin") {
    return join(home, "Library", "Application Support", "magpie-infinall")
  }
  return join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "magpie-infinall")
}

// createConversationStore is a bounded LRU of conversation ids keyed by
// hash. `file` persists only hashes, ids and anchors (never content).
export function createConversationStore({
  ttlMs = CONVERSATION_DEFAULTS.ttlMs,
  max = CONVERSATION_DEFAULTS.max,
  now = () => Date.now(),
  file = null,
} = {}) {
  const map = new Map() // key → { entry, at }; insertion order is LRU order
  // gone remembers the keys this instance claimed (and has not put back), so
  // a stale copy of the file — from before the claim — cannot resurrect a
  // used entry.
  const gone = new Map()
  // inUse counts the runs going in each conversation, in this instance's
  // memory only: the app keeps one live run per conversation, and a second
  // sent while the first runs interrupts it.
  const inUse = new Map()

  const entryOf = (v) => ({
    conversationId: v.conversationId,
    replyKey: typeof v.replyKey === "string" ? v.replyKey : undefined,
    tailKey: typeof v.tailKey === "string" ? v.tailKey : undefined,
    systemKey: typeof v.systemKey === "string" ? v.systemKey : undefined,
  })
  const usable = (v) =>
    !!v && typeof v.conversationId === "string" && Number.isFinite(v.at) && now() - v.at <= ttlMs

  if (file) {
    try {
      const db = JSON.parse(readFileSync(file, "utf8"))
      // claims made by the store that wrote this copy travel with it
      for (const [k, at] of Object.entries(db?.gone ?? {})) {
        if (Number.isFinite(at)) gone.set(k, at)
      }
      for (const [k, v] of Object.entries(db?.entries ?? {})) {
        if (!usable(v) || gone.has(k)) continue
        map.set(k, { entry: entryOf(v), at: v.at })
      }
    } catch {
      // missing or corrupt: start empty, the cache is an optimization
    }
  }

  // trim is the one place the store is cut back to max, and the one place a
  // tombstone is dropped (past the ttl it can no longer protect anything).
  const trim = () => {
    while (map.size > max) map.delete(map.keys().next().value)
    for (const [key, at] of gone) if (now() - at > ttlMs) gone.delete(key)
  }
  trim()

  let saveTimer = null
  const persist = () => {
    if (!file) return
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      try {
        // Merge with what is on disk first: two stores on one file (a host
        // being replaced, a second magpie on this computer) must not lose
        // each other's conversations — and a key claimed by either must not
        // come back from the other's copy.
        try {
          const db = JSON.parse(readFileSync(file, "utf8"))
          for (const [k, at] of Object.entries(db?.gone ?? {})) {
            if (Number.isFinite(at) && (!gone.has(k) || gone.get(k) < at)) gone.set(k, at)
          }
          // what the other copy has claimed is gone here too
          for (const k of gone.keys()) map.delete(k)
          for (const [k, v] of Object.entries(db?.entries ?? {})) {
            if (!usable(v) || gone.has(k)) continue
            const mine = map.get(k)
            if (!mine) map.set(k, { entry: entryOf(v), at: v.at })
            else if (v.at > mine.at) map.set(k, { entry: entryOf(v), at: v.at })
          }
        } catch {
          // no readable copy: what this instance holds is all there is
        }
        trim()
        const entries = {}
        for (const [k, v] of map) {
          entries[k] = {
            conversationId: v.entry.conversationId,
            at: v.at,
            replyKey: v.entry.replyKey,
            tailKey: v.entry.tailKey,
            systemKey: v.entry.systemKey,
          }
        }
        const removed = {}
        for (const [k, at] of gone) removed[k] = at
        mkdirSync(dirname(file), { recursive: true })
        const tmp = `${file}.tmp`
        writeFileSync(tmp, JSON.stringify({ entries, gone: removed }))
        renameSync(tmp, file)
      } catch {
        // best effort
      }
    }, 200)
    saveTimer.unref?.()
  }

  const live = (key) => {
    const v = map.get(key)
    if (!v) return undefined
    if (now() - v.at > ttlMs) {
      map.delete(key)
      return undefined
    }
    return v
  }

  const store = {
    has: (key) => !!live(key),
    // busy says whether a run is going in conversationId now.
    busy: (conversationId) => (inUse.get(conversationId) ?? 0) > 0,
    // hold marks conversationId as having a run going, until the release it
    // returns is called (once; later calls do nothing).
    hold(conversationId) {
      if (!conversationId) return () => {}
      inUse.set(conversationId, (inUse.get(conversationId) ?? 0) + 1)
      let released = false
      return () => {
        if (released) return
        released = true
        const n = (inUse.get(conversationId) ?? 1) - 1
        if (n > 0) inUse.set(conversationId, n)
        else inUse.delete(conversationId)
      }
    },
    // findEntry returns the first live entry matching pred, without claiming it.
    findEntry(pred) {
      for (const [key, v] of map) {
        if (now() - v.at > ttlMs) {
          map.delete(key)
          continue
        }
        if (pred(v.entry)) return { key, entry: v.entry }
      }
      return undefined
    },
    // take claims an entry: a second request with the same history starts
    // its own conversation instead of appending to one already being used.
    take(key) {
      const v = live(key)
      if (!v) return undefined
      map.delete(key)
      gone.set(key, now())
      persist()
      return v.entry
    },
    set(key, entry) {
      map.delete(key)
      map.set(key, { entry, at: now() })
      gone.delete(key)
      trim()
      persist()
    },
    // restore puts a claimed entry back after a turn that failed to commit.
    restore(key, entry) {
      if (entry) store.set(key, entry)
    },
    get size() {
      return map.size
    },
    clear() {
      map.clear()
      persist()
    },
  }
  return store
}
