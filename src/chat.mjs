// The upstream chat: a multipart form, then the run's own record.
//
// POST /chat/api/chat with a multipart body (the message, the model, the
// history) answers { run_id }, and the answer is then read from
// GET /chat/api/runs/<run_id>, whose content grows as the run writes. A
// chat has no OpenAI endpoint, no tool channel (tools are ignored) and no
// system role (the platform injects its own): the translation layer above
// this file copes with all three, and this file only speaks the upstream's
// own shape.

import { randomUUID } from "node:crypto"
import { BASE, CREDITS, modelsURL } from "./base.mjs"
import { CHAT_TIMEOUT, errorOf, jsonOf, onceAgain, reasonOf, request, waitFor } from "./http.mjs"

// What a 401/403 on these calls turned away: the access JWT they carry, not
// the refresh_token (which only /auth/refresh sees). The fetch layer renews
// and tries once more before the error reaches anyone.
const ACCESS_REJECTED = { rejected: "access token 无效或已过期" }

// multipart builds a multipart/form-data body and its Content-Type. Every
// field is sent as text, as the SPA sends them.
export function multipart(fields) {
  const boundary = `----infinall${randomUUID().replace(/-/g, "").slice(0, 12)}`
  const parts = []
  for (const [name, value] of Object.entries(fields ?? {})) {
    parts.push(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${name}"\r\n\r\n` +
        `${String(value ?? "")}\r\n`,
    )
  }
  parts.push(`--${boundary}--\r\n`)
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: parts.join(""),
  }
}

// runChat asks one chat run and follows it through the run's own record.
//
// The event stream is not how an answer is read: on a long reply the
// connection drops after about half a minute — a context event, the model,
// a ping, then close — while the run goes on writing, and a finished run is
// replayed in full. The record grows steadily instead, so it is polled and
// only the part not handed on yet is passed along.
//
// It calls fn as:
//   { type: "text", text }          the part of the answer not yet handed on
//   { type: "model", model }        the model the run routed to, once known
//   { type: "run_end", status }     the run finished, with the record's status
//   { type: "done" }                the reading is over
// conversationId names the upstream conversation the run belongs to. The
// caller keeps one id for the whole chat (conversations.mjs): a fresh id per
// run made every turn a new conversation in the app, and opening
// conversations is what the account's budget is counted against.
//
// It resolves { status, text, model } when the run is done, and throws when
// the run failed.
export async function runChat({ access, message, history = [], model, title = "", timeZone = "", conversationId = "", signal, fn } = {}) {
  const conversation = String(conversationId || `conversation-${randomUUID()}`)
  const form = multipart({
    message: String(message ?? ""),
    conversation_id: conversation,
    model: String(model ?? ""),
    history: JSON.stringify(history ?? []),
    doc_ids: "[]",
    user_seq: String(history.length),
    brand_id: "",
    web_search: "false",
    title: String(title ?? ""),
    time_zone: String(timeZone ?? ""),
  })

  const runId = await startRun({ access, form, conversation, signal })

  let text = ""
  let routedModel = ""
  let status = ""
  const deadline = Date.now() + RUN_WAIT_MS
  let step = 0
  // A run given up on (the wait ran out, the caller went away, a look
  // failed) is stopped upstream: left alone it stays live in the
  // conversation, and the next turn sent there waits behind it with nothing
  // written — which, once a chat keeps its conversation, is every turn after.
  try {
  for (;;) {
    if (signal?.aborted) throw signal.reason ?? new Error("aborted")
    const record = await readRun(access, runId, signal)
    // a look that was turned away for asking too often is not a failure of
    // the run: the service said how long to wait, so wait and look again
    if (record.throttled) {
      await pause(record.wait, signal)
      continue
    }
    if (record.model && record.model !== routedModel) {
      routedModel = record.model
      fn?.({ type: "model", model: routedModel })
    }
    // the record is the answer written so far: hand on only what is new
    if (record.content.length > text.length && record.content.startsWith(text)) {
      const delta = record.content.slice(text.length)
      text = record.content
      fn?.({ type: "text", text: delta })
    } else if (record.content && !record.content.startsWith(text)) {
      // the run rewrote what it had said: the record is what it said, so
      // take it whole rather than keep text it has since replaced
      text = record.content
    }
    status = record.status
    if (status === "error" || status === "failed") {
      const err = new Error(record.error || `对话出错（run 状态：${status}）`)
      err.signIn = ""
      throw err
    }
    if (ENDED.has(status) || Date.now() >= deadline) break
    await pause(RUN_STEPS[Math.min(step, RUN_STEPS.length - 1)], signal)
    step += 1
  }
  } finally {
    if (!ENDED.has(status)) await stopRun(access, runId)
  }
  fn?.({ type: "run_end", status: status || "ok" })
  fn?.({ type: "done" })
  return { status: status || "ok", text, model: routedModel }
}

// readRun reads what the run has said so far. Its content is a prefix of
// the answer as it is being written, and its status says whether the run
// is still going.
// POST_TRIES is how many times a run is asked for before the turn fails.
const POST_TRIES = 2
// RETRY_STATUS are the answers to the POST worth asking again after.
const RETRY_STATUS = new Set([429, 500, 502, 503, 504])
// MAYBE_STARTED are those after which the run may have started anyway: a
// gateway gave up waiting (502, 504) or the connection broke (0). The app
// itself looks for the conversation's live run then rather than posting
// again — a second POST is a second run in the conversation, which
// interrupts the first (and the first's record reads 404).
const MAYBE_STARTED = new Set([0, 502, 504])

// startRun asks the upstream to start the run and answers its run id.
async function startRun({ access, form, conversation, signal }) {
  const post = async () => {
    try {
      return await request(`${BASE}/chat/api/chat`, {
        method: "POST",
        key: access,
        headers: { "Content-Type": form.contentType },
        body: form.body,
        timeout: CHAT_TIMEOUT,
        signal,
      })
    } catch (err) {
      // a broken connection: the run may or may not have started
      if (signal?.aborted || err?.status !== 0) throw err
      return { status: 0, ok: false, text: "", headers: undefined, error: err }
    }
  }

  let started
  for (let i = 0; i < POST_TRIES; i++) {
    if (i) {
      if (MAYBE_STARTED.has(started.status)) {
        const live = await liveRun(access, conversation, signal)
        if (live) return live
      }
      await pause(started.status === 429 ? Math.max(400, waitFor(started)) : 400 * i, signal)
    }
    started = await post()
    if (started.ok || !RETRY_STATUS.has(started.status) && started.status !== 0) break
  }
  if (started.status === 0 && started.error) {
    // one last look: the broken connection may still have started it
    const live = await liveRun(access, conversation, signal)
    if (live) return live
    throw started.error
  }
  if (!started.ok) {
    if (MAYBE_STARTED.has(started.status)) {
      const live = await liveRun(access, conversation, signal)
      if (live) return live
    }
    throw errorOf(started.status, started.text, "开始对话", ACCESS_REJECTED)
  }

  const body = jsonOf(started.text)
  // run_id is what the app answers; runId / id are read too, as other
  // clients of the same endpoint have seen them
  const runId = String(
    body?.data?.run_id ?? body?.data?.runId ?? body?.data?.id ??
    body?.run_id ?? body?.runId ?? body?.id ?? "",
  ).trim()
  if (!runId) throw new Error(`对话没有返回 run_id：${reasonOf(started.text) || "响应不是预期的形状"}`)
  return runId
}

// liveRun is the id of the run going now in conversation, as the app's own
// list of live runs has it, or "" when there is none (or the list can't be
// read: then the caller asks for a run as it would have).
export async function liveRun(access, conversation, signal) {
  try {
    const res = await request(`${BASE}/chat/api/runs`, { method: "GET", key: access, signal })
    if (!res.ok) return ""
    const body = jsonOf(res.text) ?? {}
    const list = [body?.data?.runs, body?.runs, body?.data, body].find(Array.isArray) ?? []
    const hit = list.find((r) => r && String(r.conversation_id ?? "") === conversation)
    return String(hit?.id ?? hit?.run_id ?? "").trim()
  } catch (err) {
    if (signal?.aborted) throw err
    return ""
  }
}

async function readRun(access, runId, signal) {
  const res = await onceAgain(() =>
    request(`${BASE}/chat/api/runs/${encodeURIComponent(runId)}`, {
      method: "GET",
      key: access,
      signal,
    }),
    // the loop above does the waiting for a 429, so it is handed back as-is
    { retryThrottle: false },
  )
  if (res.status === 429) {
    // asking again too soon only spends more of the budget: the wait the
    // service named is handed up to the loop, which looks again after it
    return { throttled: true, wait: waitFor(res), content: "", status: "", model: "", error: "" }
  }
  if (!res.ok) throw errorOf(res.status, res.text, "读取对话状态", ACCESS_REJECTED)
  const body = jsonOf(res.text) ?? {}
  const data = body.data ?? body
  return {
    content: String(data.content ?? ""),
    status: String(data.status ?? ""),
    model: String(data.model ?? ""),
    error: String(data.error ?? data.error_message ?? ""),
  }
}

// pause waits, unless the caller gave up first.
const pause = (ms, signal) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener?.("abort", () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  })

// ENDED are the run states after which nothing more is written: a run in
// any other state when we stop following it is stopped (stopRun).
const ENDED = new Set(["done", "error", "failed", "stopped", "interrupted"])

// STOP_TIMEOUT bounds the stop asked on the way out: it must not hold up
// the error or the answer it follows.
const STOP_TIMEOUT = 5_000

// stopRun asks the upstream to stop a run, as the app's stop button does
// (POST /runs/<id>/stop, answered { stopped: true }). It is best effort and
// never throws: it runs on the way out of a turn that already has its
// outcome. The caller's signal is not used — it may be the abort that ended
// the turn.
export async function stopRun(access, runId) {
  if (!runId) return false
  try {
    const res = await request(`${BASE}/chat/api/runs/${encodeURIComponent(runId)}/stop`, {
      method: "POST",
      key: access,
      timeout: STOP_TIMEOUT,
    })
    return res.ok
  } catch {
    return false
  }
}

// RUN_WAIT_MS is how long a run is followed before the record is taken as
// final. A long answer takes minutes to write; giving up early is what made
// a good answer look like none at all.
const RUN_WAIT_MS = 280_000

// RUN_STEPS is how long to wait between looks at the record: close together
// at first, so a short answer shows at once, then a steady beat that reads
// as streaming without spending the account's request budget — the service
// counts requests against a per-minute budget, and the same budget is shared
// with the app open in a browser tab.
const RUN_STEPS = [250, 300, 400, 500, 700, 1000, 1500, 2000]

// fetchCatalog reads the models the upstream lists. which is "chat" (the
// default) or "image"; each answers a list under data.
export async function fetchCatalog({ access, which = "chat", signal } = {}) {
  const url = modelsURL(which)
  const res = await onceAgain(() =>
    request(url, {
      method: "GET",
      key: access,
      signal,
    }),
  )
  if (!res.ok) throw errorOf(res.status, res.text, "读取模型列表", ACCESS_REJECTED)
  const body = jsonOf(res.text)
  // the catalog is keyed by kind: chat lists under models, image under image
  const list = Array.isArray(body?.data) ? body.data
    : Array.isArray(body?.data?.models) ? body.data.models
    : Array.isArray(body?.models) ? body.models
    : Array.isArray(body?.image) ? body.image
    : []
  return { models: list }
}

// fetchCredits reads how much credit the account has, from its own host.
// It is a nicety the usage card shows; a failure is not an account's
// failure, and is reported as a message rather than thrown.
export async function fetchCredits({ access, signal } = {}) {
  try {
    const res = await onceAgain(() =>
      request(`${CREDITS}/api/v1/credits/balance`, {
        method: "GET",
        key: access,
        signal,
      }),
    )
    if (!res.ok) return { error: reasonOf(res.text) || `HTTP ${res.status}` }
    const body = jsonOf(res.text)
    const data = body?.data ?? body ?? {}
    // the account's balance is `total` (free + pro); the older fields are
    // read too so a tighter payload still shows something
    const amount = Number(data.total ?? data.balance ?? data.credits ?? data.amount)
    return Number.isFinite(amount) ? { balance: amount } : {}
  } catch (err) {
    return { error: err?.message ?? String(err) }
  }
}

// fetchGranted reads how much credit the account was granted in all, off its
// ledger (GET /credits/transactions): the sum of its "grant" rows. The
// balance alone tells no share, and the usage card's window needs one. It
// answers 0 when the ledger can't be read or holds no grant, and never
// throws for that.
export async function fetchGranted({ access, signal } = {}) {
  try {
    const res = await onceAgain(() =>
      request(`${CREDITS}/api/v1/credits/transactions?page=0&limit=100`, {
        method: "GET",
        key: access,
        signal,
      }),
    )
    if (!res.ok) return 0
    const body = jsonOf(res.text)
    const rows = [body?.data?.transactions, body?.transactions, body?.data].find(Array.isArray) ?? []
    let granted = 0
    for (const row of rows) {
      const amount = Number(row?.amount ?? 0)
      const kind = String(row?.transaction_type ?? row?.type ?? "")
      // a refund or a spend is not credit the account was given
      if (kind === "grant" && Number.isFinite(amount) && amount > 0) granted += amount
    }
    return granted
  } catch (err) {
    if (signal?.aborted) throw err
    return 0
  }
}

// creditWindow is the usage card's window for the account's credit, in the
// shape magpie's routing reads: used is a share, 0–100 (over 100 once the
// balance went negative), of what was granted, and amount the credit spent.
// With no grant to measure against there is no share to tell: the window
// says the balance in words only, since used: 0 would read as "all left".
export function creditWindow({ balance, granted = 0 } = {}) {
  if (!Number.isFinite(balance)) return undefined
  const left = balance.toLocaleString("zh-CN")
  if (!(granted > 0)) return { name: "credits", unit: "credits", display: `余 ${left} credits` }
  const limit = Math.max(granted, balance)
  const spent = Math.round(Math.max(0, limit - balance) * 100) / 100
  return {
    name: "credits",
    used: Math.round((spent / limit) * 10_000) / 100,
    amount: spent,
    limit,
    unit: "credits",
    display: `剩 ${left} / ${limit.toLocaleString("zh-CN")} credits`,
  }
}
